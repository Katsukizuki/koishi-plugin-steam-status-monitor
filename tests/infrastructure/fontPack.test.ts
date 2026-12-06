/**
 * 字体包服务与字体路径解析的测试，逐条移植自原插件 tests/unit/test_font_pack.py。
 *
 * 与原测试的差别只在手段上：
 * - 原测试 patch 类属性 FontPackService._stream_download 来模拟下载结果，这里用 vi.spyOn 替换实例的 streamDownload；
 * - 原测试依赖模块级全局的字体解析器（configure_font_resolver / invalidate），这里每个用例各建一个 FontResolver 实例；
 * - zip 由 yazl 生成。yazl 拒绝含 “..” 的条目名，zip-slip 用例先写占位名，再把输出里的字节改成 ../evil.otf。
 *
 * 末尾另有几组 TS 新增的用例（标题里注明 not in test_font_pack.py），覆盖原测试没有触及的真实下载路径
 * （状态码映射、体积上限、磁盘预检、退避循环、手动下载、字体解析的其余分支）。
 * 全程不访问真实网络：HTTP 走按脚本返回的假 HttpTransport，时间走注入的 Clock。
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { Readable } from 'node:stream'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { createAbortError, isAbortError, systemClock } from '../../src/application/ports/clock.js'
import type { Clock } from '../../src/application/ports/clock.js'
import { pyStr } from '../../src/domain/pyCompat.js'
import { FONT_MANIFEST_PATH, REQUIRED_FONT_FILES } from '../../src/infrastructure/assets/paths.js'
import { HttpError } from '../../src/infrastructure/http/client.js'
import type { HttpRequest, HttpResponse, HttpTransport } from '../../src/infrastructure/http/client.js'
import {
  FontPackError,
  FontPackService,
  candidateDownloadUrls,
  formatEta,
  formatProgressBar,
  loadManifest,
  safeUrl,
} from '../../src/infrastructure/fonts/packService.js'
import type { FontProgressCallback } from '../../src/infrastructure/fonts/packService.js'
import { FontResolver } from '../../src/infrastructure/fonts/resolve.js'
import { silentLogger } from '../../src/infrastructure/logging/logger.js'
import type { Logger } from '../../src/infrastructure/logging/logger.js'

const REQUIRED = [...REQUIRED_FONT_FILES]
const MIB = 1024 * 1024
const GITHUB_ZIP =
  'https://github.com/Maoer233/astrbot_plugin_steam_status_monitor' +
  '/releases/download/fonts-bundle/astrbot_plugin_steam_status_monitor-fonts.zip'

// ---- yazl：只在测试里生成 zip。它没有自带类型声明，这里按用到的接口声明最小的一份。 ----
interface YazlZipFile {
  addBuffer(buffer: Buffer, metadataPath: string): void
  end(): void
  outputStream: Readable
}
const require = createRequire(import.meta.url)
const yazl = require('yazl') as { ZipFile: new () => YazlZipFile }

// ---- 临时目录 ----
const tempDirs: string[] = []
const newTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'ssm-fontpack-'))
  tempDirs.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

// ---- 对应测试模块顶部的辅助函数 ----
const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex')

function fileSpec(name: string, payload: Buffer): { name: string; sha256: string; size: number } {
  return { name, sha256: sha256(payload), size: payload.length }
}

function payloadMap(): Record<string, Buffer> {
  return Object.fromEntries(REQUIRED.map((name) => [name, Buffer.from(`font-${name}`, 'utf8')]))
}

function writeManifest(
  path: string,
  zipBytes: Buffer,
  files: { name: string; sha256: string; size: number }[],
  url = 'https://example.com/fonts.zip',
): void {
  writeFileSync(
    path,
    JSON.stringify({
      schema_version: 1,
      pack_version: 'test-1',
      zip: { url, sha256: sha256(zipBytes), max_bytes: MIB },
      files,
      fallback_files: [],
    }),
    'utf8',
  )
}

// 与 ../evil.otf 等长的占位名（11 个字符）
const SLIP_PLACEHOLDER = 'ZZZevil.otf'

async function buildZip(entries: [string, Buffer][], patches: [string, string][] = []): Promise<Buffer> {
  const zipfile = new yazl.ZipFile()
  const chunks: Buffer[] = []
  zipfile.outputStream.on('data', (chunk: Buffer) => chunks.push(chunk))
  const finished = new Promise<void>((resolve, reject) => {
    zipfile.outputStream.on('end', () => resolve())
    zipfile.outputStream.on('error', reject)
  })
  for (const [name, data] of entries) zipfile.addBuffer(data, name)
  zipfile.end()
  await finished
  let bytes = Buffer.concat(chunks)
  for (const [from, to] of patches) {
    // 条目名出现在本地文件头与中央目录两处；占位名与目标名等长，直接改字节。
    expect(from).toHaveLength(to.length)
    let replaced = 0
    let index = bytes.indexOf(from)
    while (index !== -1) {
      bytes.write(to, index, 'utf8')
      replaced += 1
      index = bytes.indexOf(from, index + from.length)
    }
    expect(replaced, `patch ${from} → ${to}`).toBe(2)
  }
  return bytes
}

async function makeZip(
  payloads: Record<string, Buffer>,
  options: { prefix?: string; slip?: string } = {},
): Promise<Buffer> {
  const entries: [string, Buffer][] = []
  // 对应 zf.writestr(slip, b"evil")
  if (options.slip) entries.push([SLIP_PLACEHOLDER, Buffer.from('evil')])
  for (const [name, data] of Object.entries(payloads)) entries.push([`${options.prefix ?? ''}${name}`, data])
  entries.push(['readme.txt', Buffer.from('ignore me')])
  return buildZip(entries, options.slip ? [[SLIP_PLACEHOLDER, options.slip]] : [])
}

// ---- 假的 HttpTransport：按脚本返回状态码 / 头 / 响应体，可延迟、可抛错，记录全部请求 ----
interface ScriptedResponse {
  status?: number
  headers?: Record<string, string>
  body?: Buffer | string | Record<string, unknown> | unknown[]
  delayMs?: number
  error?: Error
}
type ScriptedHandler = (request: HttpRequest) => ScriptedResponse | Promise<ScriptedResponse>

class FakeTransport implements HttpTransport {
  readonly requests: HttpRequest[] = []
  private handler: ScriptedHandler = () => ({ status: 404, body: Buffer.alloc(0) })

  onRequest(handler: ScriptedHandler): this {
    this.handler = handler
    return this
  }

  async request<T = unknown>(req: HttpRequest, signal?: AbortSignal): Promise<HttpResponse<T>> {
    this.requests.push(req)
    if (signal?.aborted) throw createAbortError(signal.reason)
    const scripted = await this.handler(req)
    if (scripted.delayMs) await systemClock.sleep(scripted.delayMs, signal)
    if (scripted.error) throw scripted.error
    const body = scripted.body ?? null
    let data: unknown
    if (req.responseType === 'json') {
      data = body !== null && typeof body === 'object' && !Buffer.isBuffer(body) ? body : JSON.parse(String(body))
    } else if (req.responseType === 'text') {
      data = typeof body === 'string' ? body : Buffer.isBuffer(body) ? body.toString('utf8') : JSON.stringify(body)
    } else {
      data = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
    }
    return { status: scripted.status ?? 200, headers: scripted.headers ?? {}, data: data as T, url: req.url }
  }
}

// ---- 可手动推进的时钟：sleep 挂起直到 advance() 走到时间，支持 signal 中止 ----
interface FakeClock extends Clock {
  advance(seconds: number): Promise<void>
  readonly sleepCalls: number
}

function createFakeClock(startSeconds: number): FakeClock {
  let seconds = startSeconds
  let monoMs = 0
  let sleepCalls = 0
  interface PendingSleep {
    until: number
    resolve: () => void
    reject: (error: unknown) => void
    signal: AbortSignal | undefined
    onAbort: () => void
  }
  const pending = new Set<PendingSleep>()
  return {
    nowSeconds: () => seconds,
    nowMs: () => seconds * 1000,
    monotonicMs: () => monoMs,
    nowDate: () => new Date(seconds * 1000),
    sleep: (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(createAbortError(signal.reason))
          return
        }
        sleepCalls += 1
        const entry: PendingSleep = {
          until: monoMs + ms,
          resolve,
          reject,
          signal,
          onAbort: () => {},
        }
        entry.onAbort = () => {
          pending.delete(entry)
          reject(createAbortError(signal?.reason))
        }
        pending.add(entry)
        signal?.addEventListener('abort', entry.onAbort, { once: true })
      }),
    advance: async (delta) => {
      seconds += delta
      monoMs += delta * 1000
      for (const entry of [...pending]) {
        if (entry.until <= monoMs) {
          pending.delete(entry)
          entry.signal?.removeEventListener('abort', entry.onAbort)
          entry.resolve()
        }
      }
      // 让 await 处的后续逻辑先跑一段
      await new Promise<void>((resolve) => setImmediate(resolve))
    },
    get sleepCalls() {
      return sleepCalls
    },
  }
}

// ---- 对应 FontPackServiceTests._service ----
interface ServiceOverrides {
  bundled?: string
  enabled?: boolean
  packUrl?: string
  proxy?: string | null
  transport?: FakeTransport
  clock?: Clock
  logger?: Logger
  freeDiskBytes?: (path: string) => Promise<number>
}

function makeService(tmp: string, manifestPath: string, overrides: ServiceOverrides = {}) {
  const dataDir = join(tmp, 'data')
  mkdirSync(dataDir, { recursive: true })
  const bundledDir = overrides.bundled ?? join(tmp, 'bundled')
  mkdirSync(bundledDir, { recursive: true })
  const resolver = new FontResolver({ logger: silentLogger })
  const service = new FontPackService({
    dataDir,
    transport: overrides.transport ?? new FakeTransport(),
    clock: overrides.clock ?? systemClock,
    logger: overrides.logger ?? silentLogger,
    resolver,
    enabled: overrides.enabled,
    packUrl: overrides.packUrl,
    proxy: overrides.proxy ?? null,
    timeoutSec: 5,
    bundledDir,
    manifestPath,
    freeDiskBytes: overrides.freeDiskBytes,
  })
  return { service, resolver }
}

// 对应 _download_writer：代替 _stream_download 把现成的 zip 字节写到 dest
function downloadWriter(zipBytes: Buffer) {
  return async (service: FontPackService, _url: string, dest: string, maxBytes: number): Promise<void> => {
    if (zipBytes.length > maxBytes) {
      throw new FontPackError('字体包超过体积上限', { retryable: false, kind: 'size' })
    }
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, zipBytes)
    service.downloaded = zipBytes.length
    service.total = zipBytes.length
  }
}

describe('CandidateUrlTests (ported from test_font_pack.py)', () => {
  it('test_github_release_uses_mirrors_then_official', () => {
    const candidates = candidateDownloadUrls(GITHUB_ZIP)
    expect(candidates).toHaveLength(4)
    expect(candidates[0]!.startsWith('https://gh-proxy.com/')).toBe(true)
    expect(candidates[1]!.startsWith('https://ghproxy.net/')).toBe(true)
    expect(candidates[2]!.startsWith('https://github.akams.cn/')).toBe(true)
    expect(candidates.at(-1)).toBe(GITHUB_ZIP)
    expect(candidates.slice(0, -1).every((item) => item.includes(GITHUB_ZIP))).toBe(true)
  })

  it('test_non_github_url_is_not_wrapped', () => {
    const url = 'https://example.com/fonts.zip'
    expect(candidateDownloadUrls(url)).toEqual([url])
  })

  it('test_mirrors_can_be_disabled', () => {
    expect(candidateDownloadUrls(GITHUB_ZIP, { useMirrors: false })).toEqual([GITHUB_ZIP])
  })
})

describe('ManifestTests (ported from test_font_pack.py)', () => {
  it('test_rejects_missing_and_invalid_manifest', async () => {
    const tmp = newTempDir()
    const missing = join(tmp, 'missing.json')
    await expect(loadManifest(missing)).rejects.toBeInstanceOf(FontPackError)
    const bad = join(tmp, 'bad.json')
    writeFileSync(bad, '{', 'utf8')
    await expect(loadManifest(bad)).rejects.toBeInstanceOf(FontPackError)
  })

  it('test_rejects_non_https_and_bad_hash', async () => {
    const tmp = newTempDir()
    const path = join(tmp, 'manifest.json')
    const files = REQUIRED.map((name) => fileSpec(name, Buffer.from('x')))
    writeFileSync(
      path,
      JSON.stringify({
        schema_version: 1,
        pack_version: 'x',
        zip: { url: 'http://example.com/fonts.zip', sha256: 'ab', max_bytes: 10 },
        files,
      }),
      'utf8',
    )
    await expect(loadManifest(path)).rejects.toBeInstanceOf(FontPackError)
  })
})

describe('FontResolverTests (ported from test_font_pack.py)', () => {
  it('test_prefers_bundled_then_data_dir', () => {
    const tmp = newTempDir()
    const bundled = join(tmp, 'bundled')
    const data = join(tmp, 'data')
    mkdirSync(bundled)
    mkdirSync(join(data, 'fonts'), { recursive: true })
    const target = REQUIRED[0]!
    const bundledFile = join(bundled, target)
    writeFileSync(bundledFile, Buffer.from('bundled'))
    writeFileSync(join(data, 'fonts', target), Buffer.from('cached'))
    const resolver = new FontResolver({ logger: silentLogger })
    resolver.configure(data, bundled)
    expect(bundledFile).toBe(resolver.resolveFontPath(target))
    // tearDown: invalidate()
    resolver.invalidate()
  })

  it('test_load_truetype_does_not_raise_when_missing', () => {
    const tmp = newTempDir()
    const error = vi.fn()
    const resolver = new FontResolver({ logger: { ...silentLogger, error } })
    resolver.configure(join(tmp, 'data'), join(tmp, 'bundled'))
    const font = resolver.loadTruetype('definitely-missing.otf', 12)
    expect(font).not.toBeNull()
    const messages = error.mock.calls.map((args) => args.map((arg) => pyStr(arg)).join(' '))
    expect(messages.some((message) => message.includes('definitely-missing.otf'))).toBe(true)
    expect(messages.some((message) => message.includes('找不到字体文件'))).toBe(true)
    const firstCount = error.mock.calls.length
    resolver.loadTruetype('definitely-missing.otf', 16)
    expect(error.mock.calls.length).toBe(firstCount)
    // asyncTearDown: invalidate()
    resolver.invalidate()
  })
})

describe('FontPackServiceTests (ported from test_font_pack.py)', () => {
  it('test_bundled_fonts_skip_http', async () => {
    const tmp = newTempDir()
    const bundled = join(tmp, 'bundled')
    mkdirSync(bundled)
    for (const name of REQUIRED) writeFileSync(join(bundled, name), Buffer.from('x'))
    const { service } = makeService(tmp, join(tmp, 'missing.json'), { bundled })
    const download = vi.spyOn(service, 'streamDownload').mockRejectedValue(new Error('must not download'))
    await service.installOnce()
    expect(download).not.toHaveBeenCalled()
    expect(service.status).toBe('READY')
  })

  it('test_local_complete_skips_http', async () => {
    const payloads = payloadMap()
    const zipBytes = await makeZip(payloads)
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, zipBytes, files)
    const { service } = makeService(tmp, manifestPath)
    const fontsDir = service.fontsDir
    mkdirSync(fontsDir, { recursive: true })
    const recorded: Record<string, { sha256: string; size: number }> = {}
    for (const item of files) {
      writeFileSync(join(fontsDir, item.name), payloads[item.name]!)
      recorded[item.name] = { sha256: item.sha256, size: item.size }
    }
    writeFileSync(join(fontsDir, 'manifest.local.json'), JSON.stringify({ pack_version: 'test-1', files: recorded }), 'utf8')
    const download = vi.spyOn(service, 'streamDownload').mockRejectedValue(new Error('must not download'))
    await service.installOnce()
    expect(download).not.toHaveBeenCalled()
    expect(service.status).toBe('READY')
  })

  it('test_downloads_and_installs_zip', async () => {
    const payloads = payloadMap()
    const zipBytes = await makeZip(payloads, { prefix: 'fonts/' })
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, zipBytes, files)
    const { service, resolver } = makeService(tmp, manifestPath)
    vi.spyOn(service, 'streamDownload').mockImplementation(async (url, dest, maxBytes) =>
      downloadWriter(zipBytes)(service, url, dest, maxBytes),
    )
    await service.installOnce()
    expect(service.status).toBe('READY')
    for (const [name, data] of Object.entries(payloads)) {
      const installed = join(service.fontsDir, name)
      expect(readFileSync(installed)).toEqual(data)
    }
    expect(existsSync(service.downloadDir)).toBe(false)
    const resolved = resolver.resolveFontPath(REQUIRED[0]!)
    expect(resolved).not.toBeNull()
    expect(basename(resolved!)).toBe(REQUIRED[0])
  })

  it('test_bad_zip_hash_does_not_install', async () => {
    const payloads = payloadMap()
    const zipBytes = await makeZip(payloads)
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, Buffer.from('not-the-zip'), files)
    const { service } = makeService(tmp, manifestPath)
    vi.spyOn(service, 'streamDownload').mockImplementation(async (url, dest, maxBytes) =>
      downloadWriter(zipBytes)(service, url, dest, maxBytes),
    )
    await service.installOnce()
    expect(['FAILED', 'BACKOFF']).toContain(service.status)
    expect(REQUIRED.some((name) => existsSync(join(service.fontsDir, name)))).toBe(false)
  })

  it('test_zip_slip_is_rejected', async () => {
    const payloads = payloadMap()
    const zipBytes = await makeZip(payloads, { slip: '../evil.otf' })
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, zipBytes, files)
    const { service } = makeService(tmp, manifestPath)
    vi.spyOn(service, 'streamDownload').mockImplementation(async (url, dest, maxBytes) =>
      downloadWriter(zipBytes)(service, url, dest, maxBytes),
    )
    await service.installOnce()
    expect(['FAILED', 'BACKOFF']).toContain(service.status)
    expect(existsSync(join(tmp, 'evil.otf'))).toBe(false)
  })

  it('test_oversize_download_is_aborted', async () => {
    const payloads = payloadMap()
    const zipBytes = await makeZip(payloads)
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, zipBytes, files)
    const data = JSON.parse(readFileSync(manifestPath, 'utf8')) as { zip: { max_bytes: number } }
    data.zip.max_bytes = 8
    writeFileSync(manifestPath, JSON.stringify(data))
    const { service } = makeService(tmp, manifestPath)
    vi.spyOn(service, 'streamDownload').mockImplementation(async (url, dest, maxBytes) =>
      downloadWriter(zipBytes)(service, url, dest, maxBytes),
    )
    await service.installOnce()
    expect(['FAILED', 'BACKOFF']).toContain(service.status)
    expect(existsSync(service.downloadDir)).toBe(false)
    expect(REQUIRED.some((name) => existsSync(join(service.fontsDir, name)))).toBe(false)
  })

  it('test_falls_back_to_next_mirror', async () => {
    const payloads = payloadMap()
    const zipBytes = await makeZip(payloads)
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, zipBytes, files, GITHUB_ZIP)
    const { service } = makeService(tmp, manifestPath)
    const seen: string[] = []
    vi.spyOn(service, 'streamDownload').mockImplementation(async (url, dest, maxBytes) => {
      seen.push(url)
      if (seen.length === 1) {
        throw new FontPackError('下载字体包网络错误: ConnectTimeout', { retryable: true, kind: 'http' })
      }
      return downloadWriter(zipBytes)(service, url, dest, maxBytes)
    })
    await service.installOnce()
    expect(service.status).toBe('READY')
    expect(seen).toHaveLength(2)
    expect(seen[0]!.startsWith('https://gh-proxy.com/')).toBe(true)
    expect(seen[1]!.startsWith('https://ghproxy.net/')).toBe(true)
  })

  it('test_custom_pack_url_skips_mirrors', async () => {
    const payloads = payloadMap()
    const zipBytes = await makeZip(payloads)
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const custom = 'https://cdn.example.com/fonts.zip'
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, zipBytes, files, GITHUB_ZIP)
    const { service } = makeService(tmp, manifestPath, { packUrl: custom })
    const seen: string[] = []
    vi.spyOn(service, 'streamDownload').mockImplementation(async (url, dest, maxBytes) => {
      seen.push(url)
      return downloadWriter(zipBytes)(service, url, dest, maxBytes)
    })
    await service.installOnce()
    expect(service.status).toBe('READY')
    expect(seen).toEqual([custom])
  })

  it('test_proxy_skips_mirrors', async () => {
    const payloads = payloadMap()
    const zipBytes = await makeZip(payloads)
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, zipBytes, files, GITHUB_ZIP)
    const { service } = makeService(tmp, manifestPath, { proxy: 'http://127.0.0.1:7890' })
    const seen: string[] = []
    vi.spyOn(service, 'streamDownload').mockImplementation(async (url, dest, maxBytes) => {
      seen.push(url)
      return downloadWriter(zipBytes)(service, url, dest, maxBytes)
    })
    await service.installOnce()
    expect(service.status).toBe('READY')
    expect(seen).toEqual([GITHUB_ZIP])
  })

  it('test_cancel_cleans_download_dir', async () => {
    const tmp = newTempDir()
    const { service } = makeService(tmp, join(tmp, 'missing.json'))
    mkdirSync(service.downloadDir, { recursive: true })
    writeFileSync(join(service.downloadDir, 'fonts.zip.part'), Buffer.from('partial'))
    await service.close()
    expect(existsSync(service.downloadDir)).toBe(false)
  })
})

describe('candidate URLs / url helpers (TS additions, not in test_font_pack.py)', () => {
  it('wraps only https GitHub Release URLs and keeps netloc verbatim, like urlsplit', () => {
    const unwrapped: string[] = [
      // netloc 带端口 / 认证信息时原样保留，不等于 github.com
      'https://github.com:443/a/releases/download/x/y.zip',
      'https://user@github.com/a/releases/download/x/y.zip',
      // 不是 Release 下载路径
      'https://github.com/Maoer233/repo/archive/refs/tags/v1.zip',
      // 不是 https
      'http://github.com/a/releases/download/x/y.zip',
    ]
    for (const url of unwrapped) expect(candidateDownloadUrls(url), url).toEqual([url])
    // *.github.com 子域（如 gist.github.com）同样会被包装：原实现只判断 host.endswith(".github.com")
    expect(candidateDownloadUrls('https://gist.github.com/a/releases/download/x/y.zip')).toHaveLength(4)
    // 大小写不影响判定；镜像顺序固定
    const upper = candidateDownloadUrls('HTTPS://GITHUB.COM/a/releases/download/x/y.zip')
    expect(upper).toHaveLength(4)
    expect(upper.map((item) => new URL(item).host)).toEqual(['gh-proxy.com', 'ghproxy.net', 'github.akams.cn', 'github.com'])
    expect(candidateDownloadUrls('   ')).toEqual([])
    expect(candidateDownloadUrls(null)).toEqual([])
    expect(candidateDownloadUrls(`  ${GITHUB_ZIP}\n`)[0]).toBe(`https://gh-proxy.com/${GITHUB_ZIP}`)
  })

  it('safeUrl drops query and fragment', () => {
    expect(safeUrl('https://github.com/a/b?x=1#f')).toBe('https://github.com/a/b')
    expect(safeUrl('https://gh-proxy.com/https://github.com/a/releases/download/x/y.zip?t=1#f')).toBe(
      'https://gh-proxy.com/https://github.com/a/releases/download/x/y.zip',
    )
    expect(safeUrl('https://')).toBe('https:')
  })

  it('format_progress_bar matches the Python output (incl. round-half-to-even)', () => {
    expect(formatProgressBar(0, 0)).toBe('已下载 0.0 MB')
    expect(formatProgressBar(0, null)).toBe('已下载 0.0 MB')
    expect(formatProgressBar(1536, null)).toBe('已下载 0.0 MB')
    expect(formatProgressBar(MIB, 4 * MIB)).toBe(`${'▓'.repeat(5)}${'░'.repeat(15)} 25% (1.0 MB / 4.0 MB)`)
    // ratio*20 与 ratio*100 恰为 .5：Python 的 round 取偶数，JS 的 Math.round 会进位
    expect(formatProgressBar(1, 40)).toBe(`${'░'.repeat(20)} 2% (0.0 MB / 0.0 MB)`)
    expect(formatProgressBar(3, 40)).toBe(`${'▓▓'}${'░'.repeat(18)} 8% (0.0 MB / 0.0 MB)`)
    expect(formatProgressBar(0, 4 * MIB)).toBe(`${'░'.repeat(20)} 0% (0.0 MB / 4.0 MB)`)
    expect(formatProgressBar(4 * MIB, 4 * MIB)).toBe(`${'▓'.repeat(20)} 100% (4.0 MB / 4.0 MB)`)
    // 超出与负数都被夹到 [0, 1]
    expect(formatProgressBar(5 * MIB, 4 * MIB)).toBe(`${'▓'.repeat(20)} 100% (5.0 MB / 4.0 MB)`)
  })

  it('_format_eta formatting', () => {
    expect(formatEta(null)).toBe('计算中')
    expect(formatEta(-1)).toBe('计算中')
    expect(formatEta(0)).toBe('0 秒')
    expect(formatEta(59)).toBe('59 秒')
    expect(formatEta(60)).toBe('1 分 0 秒')
    expect(formatEta(61)).toBe('1 分 1 秒')
    expect(formatEta(125.9)).toBe('2 分 5 秒')
    expect(formatEta(3599)).toBe('59 分 59 秒')
    expect(formatEta(3600)).toBe('1 小时 0 分')
    expect(formatEta(3720)).toBe('1 小时 2 分')
    expect(formatEta(7200)).toBe('2 小时 0 分')
  })
})

describe('manifest validation (TS additions, not in test_font_pack.py)', () => {
  it('loads the manifest shipped in assets/fonts', async () => {
    const manifest = await loadManifest(FONT_MANIFEST_PATH)
    expect(manifest.packVersion).toBe('fonts-bundle')
    expect(manifest.schemaVersion).toBe(1)
    expect(manifest.zipUrl).toBe(GITHUB_ZIP)
    expect(manifest.maxBytes).toBe(80 * MIB)
    expect(manifest.zipSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(manifest.files.map((item) => item.name)).toEqual(REQUIRED)
    expect(manifest.files.every((item) => item.size > 0 && /^[0-9a-f]{64}$/.test(item.sha256))).toBe(true)
    expect(manifest.fallbackFiles).toEqual([])
  })

  it('normalizes fields the way load_manifest does', async () => {
    const tmp = newTempDir()
    const path = join(tmp, 'manifest.json')
    const files = REQUIRED.map((name) => fileSpec(name, Buffer.from('x')))
    files[0] = { name: REQUIRED[0]!, sha256: files[0]!.sha256.toUpperCase(), size: 1 }
    writeFileSync(
      path,
      JSON.stringify({
        schema_version: 0,
        pack_version: 'pack "quoted"',
        zip: { url: 'HTTPS://EXAMPLE.com/fonts.zip', sha256: 'AB'.repeat(32), max_bytes: 0 },
        files,
        fallback_files: 'ignored',
      }),
      'utf8',
    )
    const manifest = await loadManifest(path)
    // schema_version / max_bytes 为 0（假值）时回落默认值；哈希统一小写
    expect(manifest.schemaVersion).toBe(1)
    expect(manifest.maxBytes).toBe(80 * MIB)
    expect(manifest.packVersion).toBe('pack "quoted"')
    expect(manifest.zipUrl).toBe('HTTPS://EXAMPLE.com/fonts.zip')
    expect(manifest.zipSha256).toBe('ab'.repeat(32))
    expect(manifest.files[0]).toEqual({ name: REQUIRED[0], sha256: sha256(Buffer.from('x')), size: 1 })
  })

  it('rejects a manifest that lacks a required font, has a bad file entry, or has no files', async () => {
    const tmp = newTempDir()
    const path = join(tmp, 'manifest.json')
    const good = REQUIRED.map((name) => fileSpec(name, Buffer.from('x')))
    const base = {
      schema_version: 1,
      pack_version: 'x',
      zip: { url: 'https://example.com/fonts.zip', sha256: 'ab'.repeat(32), max_bytes: 10 },
    }
    writeFileSync(path, JSON.stringify({ ...base, files: good.slice(0, -1) }), 'utf8')
    await expect(loadManifest(path)).rejects.toThrow('字体清单缺少必需文件: MiSans-Light.ttf')

    writeFileSync(path, JSON.stringify({ ...base, files: [] }), 'utf8')
    await expect(loadManifest(path)).rejects.toThrow('字体清单缺少 files')

    writeFileSync(path, JSON.stringify({ ...base, files: { a: 1 } }), 'utf8')
    await expect(loadManifest(path)).rejects.toThrow('字体清单缺少 files')

    const zeroSize = good.map((item) => ({ ...item }))
    zeroSize[1] = { ...zeroSize[1]!, size: 0 }
    writeFileSync(path, JSON.stringify({ ...base, files: zeroSize }), 'utf8')
    await expect(loadManifest(path)).rejects.toThrow(`字体清单文件项无效: ${REQUIRED[1]}`)

    writeFileSync(path, JSON.stringify({ ...base, files: [...good, { name: '', sha256: 'ab', size: -1 }] }), 'utf8')
    await expect(loadManifest(path)).rejects.toThrow('字体清单文件项无效: ')

    writeFileSync(path, JSON.stringify({ ...base, zip: { ...base.zip, sha256: 'yz'.repeat(32) }, files: good }), 'utf8')
    await expect(loadManifest(path)).rejects.toThrow('字体包 SHA256 无效')

    writeFileSync(path, JSON.stringify([]), 'utf8')
    await expect(loadManifest(path)).rejects.toMatchObject({ kind: 'manifest', retryable: false })

    writeFileSync(path, '{', 'utf8')
    await expect(loadManifest(path)).rejects.toThrow(/^字体清单无法解析: /)
  })
})

describe('FontResolver (TS additions, not in test_font_pack.py)', () => {
  it('uses the default name for empty input, Medium for bold, and reports bundled completeness', () => {
    const tmp = newTempDir()
    const bundled = join(tmp, 'bundled')
    mkdirSync(bundled)
    for (const name of REQUIRED) writeFileSync(join(bundled, name), Buffer.from('x'))
    const resolver = new FontResolver({ logger: silentLogger, bundledDir: bundled })
    expect(resolver.resolveFontPath('')).toBe(join(bundled, 'NotoSansHans-Regular.otf'))
    expect(resolver.resolveFontPath('NotoSansHans-Regular.otf', { bold: true })).toBe(
      join(bundled, 'NotoSansHans-Medium.otf'),
    )
    expect(resolver.bundledFontsComplete()).toBe(true)
    expect(resolver.bundledFontsComplete(join(tmp, 'nowhere'))).toBe(false)
  })

  it('prefers the bundled file over the data dir, then finds a differently-cased name in the data dir on Windows', () => {
    const tmp = newTempDir()
    const bundled = join(tmp, 'bundled')
    const data = join(tmp, 'data')
    mkdirSync(bundled)
    mkdirSync(join(data, 'fonts'), { recursive: true })
    writeFileSync(join(bundled, REQUIRED[0]!), Buffer.from('bundled'))
    writeFileSync(join(data, 'fonts', REQUIRED[0]!), Buffer.from('cached'))
    writeFileSync(join(data, 'fonts', 'notosanshans-medium.otf'), Buffer.from('other-case'))
    const resolver = new FontResolver({ logger: silentLogger, bundledDir: bundled, platform: 'win32' })
    resolver.configure(data, bundled)
    expect(resolver.resolveFontPath(REQUIRED[0]!)).toBe(join(bundled, REQUIRED[0]!))
    // 内置目录没有 Medium：数据目录里只有另一种大小写的文件名，靠 Windows 的大小写不敏感扫描找到
    const medium = resolver.resolveFontPath(REQUIRED[1]!)
    expect(medium).not.toBeNull()
    expect(medium!.toLowerCase()).toBe(join(data, 'fonts', 'notosanshans-medium.otf').toLowerCase())
    expect(readFileSync(medium!).toString()).toBe('other-case')
  })

  it('falls back to system fonts in the documented order', () => {
    const tmp = newTempDir()
    const windir = join(tmp, 'windir')
    mkdirSync(join(windir, 'Fonts'), { recursive: true })
    writeFileSync(join(windir, 'Fonts', 'msyh.ttc'), Buffer.from('yahei'))
    const missing = join(tmp, 'missing')
    const resolver = new FontResolver({ logger: silentLogger, platform: 'win32', windir, bundledDir: missing })
    resolver.configure(join(tmp, 'data'), missing)
    expect(resolver.systemFontCandidates('NotoSansHans-Regular.otf')).toEqual([
      join(windir, 'Fonts', 'msyh.ttc'),
      join(windir, 'Fonts', 'msyh.ttc'),
    ])
    expect(resolver.systemFontCandidates('MiSans-Bold.ttf')).toEqual([
      join(windir, 'Fonts', 'msyhbd.ttc'),
      join(windir, 'Fonts', 'msyh.ttc'),
    ])
    expect(resolver.systemFontCandidates('NotoSansHans-Medium.otf')[0]).toBe(join(windir, 'Fonts', 'msyhbd.ttc'))
    expect(resolver.resolveFontPath('NotoSansHans-Regular.otf')).toBe(join(windir, 'Fonts', 'msyh.ttc'))
    // msyhbd.ttc 不存在 → 第二个候选
    expect(resolver.resolveFontPath('MiSans-Bold.ttf')).toBe(join(windir, 'Fonts', 'msyh.ttc'))
    expect(new FontResolver({ platform: 'darwin' }).systemFontCandidates('x')).toEqual([
      '/System/Library/Fonts/PingFang.ttc',
      '/System/Library/Fonts/STHeiti Light.ttc',
      '/Library/Fonts/Arial Unicode.ttf',
    ])
    expect(new FontResolver({ platform: 'linux' }).systemFontCandidates('x')).toHaveLength(5)
    expect(new FontResolver({ platform: 'linux' }).systemFontCandidates('x', true)[1]).toBe(
      '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc',
    )
  })

  it('caches negative results and only the logged missing names until invalidate()', () => {
    const tmp = newTempDir()
    const bundled = join(tmp, 'bundled')
    mkdirSync(bundled)
    const error = vi.fn()
    const resolver = new FontResolver({
      logger: { ...silentLogger, error },
      platform: 'win32',
      windir: join(tmp, 'no-windir'),
      bundledDir: bundled,
    })
    resolver.configure(join(tmp, 'data'), bundled)
    expect(resolver.resolveFontPath('NotoSansHans-Regular.otf')).toBeNull()
    expect(error).toHaveBeenCalledTimes(1)
    expect(error.mock.calls[0]![0]).toBe('[Font] 找不到字体文件 NotoSansHans-Regular.otf，卡片可能出现方块字')
    writeFileSync(join(bundled, 'NotoSansHans-Regular.otf'), Buffer.from('late'))
    // 负结果被缓存，同一种字体只报一次
    expect(resolver.resolveFontPath('NotoSansHans-Regular.otf')).toBeNull()
    expect(error).toHaveBeenCalledTimes(1)
    resolver.invalidate()
    expect(resolver.resolveFontPath('NotoSansHans-Regular.otf')).toBe(join(bundled, 'NotoSansHans-Regular.otf'))
    // 缓存键区分 bold：同一个名字加 bold 解析到的是 Medium
    expect(resolver.resolveFontPath('NotoSansHans-Regular.otf', { bold: true })).toBeNull()
    expect(error).toHaveBeenCalledTimes(2)
    expect(error.mock.calls[1]![0]).toBe('[Font] 找不到字体文件 NotoSansHans-Medium.otf，卡片可能出现方块字')
  })

  it('loadTruetype walks name → fallback paths → system fonts → default, honouring canLoad', () => {
    const tmp = newTempDir()
    const missing = join(tmp, 'missing')
    mkdirSync(missing)
    const primary = join(tmp, 'Primary.otf')
    const broken = join(tmp, 'Broken.otf')
    writeFileSync(primary, Buffer.from('primary'))
    writeFileSync(broken, Buffer.from('broken'))
    const error = vi.fn()
    const resolver = new FontResolver({
      logger: { ...silentLogger, error },
      platform: 'win32',
      windir: join(tmp, 'no-windir'),
      bundledDir: missing,
    })
    resolver.configure(join(tmp, 'data'), missing)
    // fallbacks 里是现成的文件路径：直接使用，不走解析
    expect(resolver.loadTruetype('definitely-missing.otf', 22, [null, undefined, '', primary])).toEqual({
      path: primary,
      size: 22,
      source: 'file',
      name: primary,
    })
    // canLoad 返回 false 视同加载失败，换下一个候选
    const probed: string[] = []
    const picked = resolver.loadTruetype('definitely-missing.otf', 22, [broken, primary], (path) => {
      probed.push(path)
      return path !== broken
    })
    expect(picked).toMatchObject({ path: primary, source: 'file' })
    expect(probed).toEqual([broken, primary])
    // 按文件名解析到的字体
    writeFileSync(join(missing, 'Named.otf'), Buffer.from('named'))
    expect(resolver.loadTruetype('Named.otf', 9)).toEqual({
      path: join(missing, 'Named.otf'),
      size: 9,
      source: 'named',
      name: 'Named.otf',
    })
    // 全部落空：path = null（对应回退 PIL 默认字体）。
    // 到这里一共报过三条：找不到 definitely-missing.otf、找不到 nothing.otf、nothing.otf 回退默认字体
    expect(resolver.loadTruetype('nothing.otf', 12)).toEqual({
      path: null,
      size: 12,
      source: 'default',
      name: 'nothing.otf',
    })
    expect(error).toHaveBeenCalledTimes(3)
    expect(error.mock.calls[2]![0]).toBe('[Font] 字体 nothing.otf 加载失败，已回退默认字体，卡片可能出现方块字')
    expect(resolver.loadTruetype('nothing.otf', 14).path).toBeNull()
    expect(error).toHaveBeenCalledTimes(3)
  })
})

describe('FontPackService download path (TS additions, not in test_font_pack.py)', () => {
  it('maps HTTP statuses the way the httpx branch does', async () => {
    const tmp = newTempDir()
    const cases: [number, string, boolean][] = [
      [404, 'http_not_found', true],
      [410, 'http_not_found', true],
      [408, 'http', true],
      [425, 'http', true],
      [429, 'http', true],
      [500, 'http', true],
      [503, 'http', true],
      [401, 'http', false],
      [403, 'http', false],
      [418, 'http', false],
    ]
    for (const [status, kind, retryable] of cases) {
      const transport = new FakeTransport().onRequest(() => ({ status, body: Buffer.from('x') }))
      const { service } = makeService(tmp, join(tmp, 'missing.json'), { transport })
      const dest = join(tmp, `status-${status}.zip`)
      const error = await service
        .streamDownload('https://example.com/fonts.zip', dest, 1024)
        .catch((err: unknown) => err)
      expect(error, `HTTP ${status}`).toBeInstanceOf(FontPackError)
      expect(error, `HTTP ${status}`).toMatchObject({ kind, retryable })
      expect((error as FontPackError).message, `HTTP ${status}`).toBe(
        kind === 'http_not_found' ? `字体包不存在 (HTTP ${status})` : `下载字体包失败 (HTTP ${status})`,
      )
      expect(existsSync(dest), `HTTP ${status}`).toBe(false)
    }
    // 2xx 以外的其它状态（例如没有 Location 的 3xx）与 Python 一样按成功处理，响应体落盘
    const transport = new FakeTransport().onRequest(() => ({ status: 304, body: Buffer.from('body') }))
    const { service } = makeService(tmp, join(tmp, 'missing.json'), { transport })
    const dest = join(tmp, 'status-304.zip')
    await service.streamDownload('https://example.com/fonts.zip', dest, 1024)
    expect(readFileSync(dest)).toEqual(Buffer.from('body'))
  })

  it('maps transport errors: too-large → size (not retryable); timeout / network / proxy → retryable http', async () => {
    const tmp = newTempDir()
    const expectations: [HttpError, string, string, boolean][] = [
      [new HttpError('too-large', '响应体超过上限 1024 字节'), 'size', '字体包超过体积上限', false],
      [new HttpError('timeout', '请求超时'), 'http', '下载字体包网络错误: ReadTimeout', true],
      [new HttpError('network', 'ECONNRESET'), 'http', '下载字体包网络错误: ConnectError', true],
      [new HttpError('proxy', '不支持的代理协议'), 'http', '下载字体包网络错误: ProxyError', true],
    ]
    for (const [transportError, kind, message, retryable] of expectations) {
      const transport = new FakeTransport().onRequest(() => ({ error: transportError }))
      const { service } = makeService(tmp, join(tmp, 'missing.json'), { transport })
      const dest = join(tmp, `error-${kind}-${transportError.kind}.zip`)
      writeFileSync(dest, Buffer.from('partial'))
      const error = await service
        .streamDownload('https://example.com/fonts.zip', dest, 1024)
        .catch((err: unknown) => err)
      expect(error, transportError.kind).toBeInstanceOf(FontPackError)
      expect(error, transportError.kind).toMatchObject({ kind, retryable, message })
      expect(existsSync(dest), transportError.kind).toBe(false)
    }
  })

  it('invalid urls stay generic errors (httpx.InvalidURL is not an HTTPError)', async () => {
    const tmp = newTempDir()
    const transport = new FakeTransport().onRequest(() => ({ error: new HttpError('invalid-url', '无效的请求地址') }))
    const { service } = makeService(tmp, join(tmp, 'missing.json'), { transport })
    await expect(service.streamDownload('https://example.com/fonts.zip', join(tmp, 'x.zip'), 1024)).rejects.toBeInstanceOf(
      HttpError,
    )
  })

  it('rejects a declared Content-Length above max_bytes as a size error before writing anything', async () => {
    const tmp = newTempDir()
    const body = Buffer.alloc(4096, 1)
    const transport = new FakeTransport().onRequest(() => ({
      status: 200,
      headers: { 'content-length': String(body.length) },
      body,
    }))
    const { service } = makeService(tmp, join(tmp, 'missing.json'), { transport })
    const dest = join(tmp, 'part.zip')
    const error = await service.streamDownload('https://example.com/fonts.zip', dest, 1024).catch((err: unknown) => err)
    expect(error).toMatchObject({ kind: 'size', retryable: false, message: '字体包超过体积上限' })
    expect(service.total).toBe(4096)
    expect(existsSync(dest)).toBe(false)
  })

  it('counts 64 KiB chunks, takes total from Content-Length and reports progress at 2 MiB and at the end', async () => {
    const payloads = payloadMap()
    // 随机字节不可压缩，zip 体积略大于 2 MiB
    const padding = randomBytes(2 * MIB + 1)
    const zipBytes = await makeZip({ ...payloads, 'padding.bin': padding })
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, zipBytes, files)
    const data = JSON.parse(readFileSync(manifestPath, 'utf8')) as { zip: { max_bytes: number } }
    data.zip.max_bytes = 8 * MIB
    writeFileSync(manifestPath, JSON.stringify(data))

    const transport = new FakeTransport().onRequest(() => ({
      status: 200,
      headers: { 'content-length': String(zipBytes.length) },
      body: zipBytes,
    }))
    // 单调时钟从 0 起步：进度只在“第一块”与“每 2 MiB”处触发，不受“距上次 ≥ 2 秒”影响
    const clock = createFakeClock(1_700_000_000)
    const { service } = makeService(tmp, manifestPath, { transport, clock })
    const progress = vi.fn<FontProgressCallback>()
    const text = await service.downloadNow(progress)
    expect(service.status).toBe('READY')
    expect(service.downloaded).toBe(zipBytes.length)
    expect(service.total).toBe(zipBytes.length)
    // 第一块（64 KiB）就上报一次（与原实现一致，见 streamDownload 里的说明），之后只有收尾：
    // 假时钟不走动，“距上次上报 ≥ 2 秒”不再成立；按字节的上报点在“上次上报 + 2 MiB”，
    // 而这个包只比 2 MiB 大几十字节。
    expect(progress).toHaveBeenCalledTimes(2)
    expect(progress.mock.calls.map((call) => [call[0].downloaded, call[0].force])).toEqual([
      [64 * 1024, false],
      [zipBytes.length, true],
    ])
    expect(progress.mock.calls[0]![0]).toEqual({
      downloaded: 64 * 1024,
      total: zipBytes.length,
      eta: null,
      // 65536 / 2098791 × 20 ≈ 0.6246，四舍五入后亮 1 格（实现按 Python round 取整，这里逐字核对）
      bar: `${'▓'}${'░'.repeat(19)} 3% (0.1 MB / 2.0 MB)`,
      etaText: '计算中',
      force: false,
    })
    expect(progress.mock.calls[1]![0]).toMatchObject({
      downloaded: zipBytes.length,
      total: zipBytes.length,
      bar: `${'▓'.repeat(20)} 100% (2.0 MB / 2.0 MB)`,
      force: true,
    })
    expect(text).toBe(['字体状态：已就绪', '资源版本：test-1', '已就绪文件：5/5'].join('\n'))
    // 本地清单记录了版本、安装时间与每个文件的大小和哈希
    expect(JSON.parse(readFileSync(join(service.fontsDir, 'manifest.local.json'), 'utf8'))).toEqual({
      pack_version: 'test-1',
      installed_at: 1_700_000_000,
      files: Object.fromEntries(files.map((item) => [item.name, { sha256: item.sha256, size: item.size }])),
    })
    expect(existsSync(join(service.downloadDir))).toBe(false)
  })

  it('reports again every 2 MiB downloaded since the previous report', async () => {
    const payloads = payloadMap()
    const padding = randomBytes(5 * MIB)
    const zipBytes = await makeZip({ ...payloads, 'padding.bin': padding })
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, zipBytes, files)
    const data = JSON.parse(readFileSync(manifestPath, 'utf8')) as { zip: { max_bytes: number } }
    data.zip.max_bytes = 8 * MIB
    writeFileSync(manifestPath, JSON.stringify(data))

    const transport = new FakeTransport().onRequest(() => ({
      status: 200,
      headers: { 'content-length': String(zipBytes.length) },
      body: zipBytes,
    }))
    const { service } = makeService(tmp, manifestPath, { transport, clock: createFakeClock(1_700_000_000) })
    const progress = vi.fn<FontProgressCallback>()

    await service.downloadNow(progress)

    expect(service.status).toBe('READY')
    expect(service.downloaded).toBe(zipBytes.length)
    // 上报点是 64 KiB 的整数倍：首块之后每满 2 MiB（32 块）再报一次，最后强制收尾
    expect(progress.mock.calls.map((call) => [call[0].downloaded, call[0].force])).toEqual([
      [64 * 1024, false],
      [33 * 64 * 1024, false],
      [65 * 64 * 1024, false],
      [zipBytes.length, true],
    ])
    expect(progress.mock.calls[1]![0]).toMatchObject({ total: zipBytes.length, etaText: '计算中' })
    // 2162688 / 总长 ≈ 0.4125：亮 8 格、显示 41%
    expect(progress.mock.calls[1]![0].bar).toBe(`${'▓'.repeat(8)}${'░'.repeat(12)} 41% (2.1 MB / 5.0 MB)`)
  })

  it('downloads through the mirrors in order, skipping the ones that fail, then the official URL', async () => {
    const payloads = payloadMap()
    const zipBytes = await makeZip(payloads)
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, zipBytes, files, GITHUB_ZIP)
    const warn = vi.fn()
    const transport = new FakeTransport().onRequest((request) => {
      if (request.url === GITHUB_ZIP) {
        return { status: 200, headers: { 'content-length': String(zipBytes.length) }, body: zipBytes }
      }
      if (request.url.startsWith('https://gh-proxy.com/')) return { status: 404, body: Buffer.from('not found') }
      if (request.url.startsWith('https://ghproxy.net/')) return { status: 503, body: Buffer.from('unavailable') }
      // github.akams.cn：能下载，但内容对不上清单里的 SHA256
      return { status: 200, body: Buffer.from('corrupt') }
    })
    const { service } = makeService(tmp, manifestPath, { transport, logger: { ...silentLogger, warn } })
    const done = service.ensureReady()
    await done
    expect(service.status).toBe('READY')
    expect(service.packVersion).toBe('test-1')
    expect(service.snapshot()).toEqual({
      status: 'READY',
      statusLabel: '已就绪',
      packVersion: 'test-1',
      readyFiles: 5,
      totalFiles: 5,
      error: '',
      nextRetryAt: 0,
      downloaded: zipBytes.length,
      total: zipBytes.length,
      enabled: true,
    })
    expect(transport.requests.map((request) => request.url)).toEqual([
      `https://gh-proxy.com/${GITHUB_ZIP}`,
      `https://ghproxy.net/${GITHUB_ZIP}`,
      `https://github.akams.cn/${GITHUB_ZIP}`,
      GITHUB_ZIP,
    ])
    expect(transport.requests.every((request) => request.followRedirects === true)).toBe(true)
    expect(transport.requests.every((request) => request.maxBytes === MIB)).toBe(true)
    // timeout_sec=5 被抬到下限 10 秒
    expect(transport.requests[0]!.timeoutMs).toBe(10_000)
    // 每个失败的源各报一次，且只打印去掉查询串的地址
    expect(warn.mock.calls.map((args) => args[0])).toEqual([
      `[Font] 字体包源失败 https://gh-proxy.com/${GITHUB_ZIP}：字体包不存在 (HTTP 404)`,
      `[Font] 字体包源失败 https://ghproxy.net/${GITHUB_ZIP}：下载字体包失败 (HTTP 503)`,
      `[Font] 字体包源失败 https://github.akams.cn/${GITHUB_ZIP}：字体包 SHA256 校验失败`,
    ])
    // 再调 ensureReady() 重新检查一遍：数据目录已完整，不再发请求
    await service.ensureReady()
    expect(transport.requests).toHaveLength(4)
    expect(service.status).toBe('READY')
  })

  it('reports a zip that lacks a font, a font with the wrong content, or a non-zip archive', async () => {
    const payloads = payloadMap()
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const incomplete = await makeZip(Object.fromEntries(Object.entries(payloads).slice(0, -1)))
    const tampered = await makeZip({ ...payloads, [REQUIRED[2]!]: Buffer.from('tampered') })
    const cases: [string, Buffer, string][] = [
      ['incomplete', incomplete, '字体包缺少文件: MiSans-Light.ttf'],
      ['tampered', tampered, `${REQUIRED[2]} 大小不匹配`],
      ['not-a-zip', Buffer.from('this is not a zip archive at all'), '字体包不是有效 zip'],
    ]
    for (const [label, zipBytes, message] of cases) {
      const manifestPath = join(tmp, `${label}-manifest.json`)
      writeManifest(manifestPath, zipBytes, files)
      const transport = new FakeTransport().onRequest(() => ({ status: 200, body: zipBytes }))
      const { service } = makeService(tmp, manifestPath, { transport })
      await service.installOnce()
      expect(service.status, label).toBe('BACKOFF')
      expect(service.error, label).toBe(message)
      expect(REQUIRED.some((name) => existsSync(join(service.fontsDir, name))), label).toBe(false)
      expect(existsSync(service.downloadDir), label).toBe(false)
      expect(existsSync(join(service.fontsDir, 'manifest.local.json')), label).toBe(false)
    }
  })

  it('extracts by file name: nested and backslash-separated entries are accepted, absolute paths are rejected', async () => {
    const payloads = payloadMap()
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const transport = new FakeTransport()
    // 每个用例各用一个数据目录：否则前一个装好后，后一个会因“数据目录已完整”直接就绪
    const install = async (zipBytes: Buffer): Promise<FontPackService> => {
      const caseDir = newTempDir()
      const manifestPath = join(caseDir, 'manifest.json')
      writeManifest(manifestPath, zipBytes, files)
      transport.onRequest(() => ({ status: 200, body: zipBytes }))
      const { service } = makeService(caseDir, manifestPath, { transport })
      await service.installOnce()
      return service
    }
    // 所有条目都放在 fonts/ 子目录里；第 4 个（MiSans-Bold）的名字按用例替换
    const nestedEntries = (boldEntry: string): [string, Buffer][] =>
      REQUIRED.map((name) => [`fonts/${name === REQUIRED[3] ? boldEntry : name}`, payloads[name]!])
    // 反斜杠分隔的条目名：原实现把反斜杠当斜杠、只取文件名，照常安装
    const installed = await install(
      await buildZip(nestedEntries('ZiSans-Bold.ttf'), [['fonts/ZiSans-Bold.ttf', 'fonts\\MiSans-Bold.ttf']]),
    )
    expect(installed.status).toBe('READY')
    expect(readFileSync(join(installed.fontsDir, REQUIRED[3]!))).toEqual(payloads[REQUIRED[3]!])
    // 以 / 开头的条目名：非法路径，不安装，任何位置都不出现该文件
    const rejected = await install(
      await buildZip([['Zevil.otf', Buffer.from('evil')], ...nestedEntries('MiSans-Bold.ttf')], [['Zevil.otf', '/evil.otf']]),
    )
    expect(rejected.status).toBe('FAILED')
    expect(rejected.error).toBe('字体包包含非法路径')
    expect(REQUIRED.some((name) => existsSync(join(rejected.fontsDir, name)))).toBe(false)
    expect(existsSync(join(rejected.dataDir, '..', 'evil.otf'))).toBe(false)
    expect(existsSync(join(rejected.dataDir, '..', '..', 'evil.otf'))).toBe(false)
    expect(existsSync(rejected.downloadDir)).toBe(false)
  })

  it('refuses to download when free disk space is below max_bytes + files + 16 MiB', async () => {
    const payloads = payloadMap()
    const zipBytes = await makeZip(payloads)
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, zipBytes, files)
    const transport = new FakeTransport().onRequest(() => ({ status: 200, body: zipBytes }))
    const filesSize = files.reduce((sum, item) => sum + item.size, 0)
    // 1 MiB + 117 字节的字体 + 16 MiB 预留，差 1 字节
    const needed = MIB + filesSize + 16 * MIB
    const freeDiskBytes = vi.fn(async () => needed - 1)
    const { service } = makeService(tmp, manifestPath, { transport, freeDiskBytes })
    await service.installOnce()
    expect(freeDiskBytes).toHaveBeenCalledWith(service.fontsDir)
    expect(service.status).toBe('FAILED')
    expect(service.error).toBe('磁盘空间不足，需要约 17 MB')
    expect(transport.requests).toEqual([])
    // 空间刚好够就放行
    freeDiskBytes.mockImplementation(async () => needed)
    await service.installOnce()
    expect(service.status).toBe('READY')
    expect(transport.requests).toHaveLength(1)
  })

  it('reports a failing disk usage probe as a non-retryable disk error', async () => {
    const payloads = payloadMap()
    const zipBytes = await makeZip(payloads)
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, zipBytes, files)
    const { service } = makeService(tmp, manifestPath, {
      freeDiskBytes: async () => {
        throw new Error('EIO')
      },
    })
    await service.installOnce()
    expect(service.status).toBe('FAILED')
    expect(service.error).toBe('无法检查磁盘空间: Error: EIO')
  })
})

describe('FontPackService retry policy (TS additions, not in test_font_pack.py)', () => {
  async function setupNotFoundLoop(tmp: string) {
    const payloads = payloadMap()
    const zipBytes = await makeZip(payloads)
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, zipBytes, files, GITHUB_ZIP)
    const transport = new FakeTransport().onRequest(() => ({ status: 404, body: Buffer.from('not found') }))
    const warn = vi.fn()
    const clock = createFakeClock(1_700_000_000)
    const { service } = makeService(tmp, manifestPath, { transport, clock, logger: { ...silentLogger, warn } })
    const done = service.ensureReady()
    return { service, transport, warn, clock, done }
  }

  it('backs off 60 / 300 / 900 / 1800 / 3600 s and stops after five 404 rounds', async () => {
    const tmp = newTempDir()
    const { service, transport, warn, clock, done } = await setupNotFoundLoop(tmp)
    await vi.waitFor(() => expect(service.status).toBe('BACKOFF'))
    // 每一轮把 4 个源都试一遍；404 类按“轮”累计，取最后一个源的 kind
    expect(transport.requests).toHaveLength(4)
    expect(service.error).toBe('字体包不存在 (HTTP 404)')
    expect(service.nextRetryAt).toBe(clock.nowSeconds() + 60)
    expect(service.formatStatusText()).toBe(
      ['字体状态：等待重试', '资源版本：test-1', '已就绪文件：0/5', '原因：字体包不存在 (HTTP 404)', '下次重试：1 分 0 秒'].join(
        '\n',
      ),
    )

    // 第 2～4 轮：每轮退避 300 / 900 / 1800 秒
    const schedule = [300, 900, 1800]
    for (const [index, delay] of schedule.entries()) {
      const previous = service.nextRetryAt
      await clock.advance(service.nextRetryAt - clock.nowSeconds())
      await vi.waitFor(() => expect(transport.requests).toHaveLength(4 * (index + 2)), { timeout: 5000 })
      expect(service.status).toBe('BACKOFF')
      expect(service.nextRetryAt).toBe(previous + delay)
    }
    // 第 5 轮 404：达到上限，停止自动重试
    await clock.advance(service.nextRetryAt - clock.nowSeconds())
    await vi.waitFor(() => expect(transport.requests).toHaveLength(20), { timeout: 5000 })
    await done
    expect(service.status).toBe('FAILED')
    expect(clock.sleepCalls).toBe(4)
    expect(warn.mock.calls.filter((args) => pyStr(args[0]).includes('后重试')).map((args) => args[0])).toEqual([
      '[Font] 字体下载失败，1 分 0 秒 后重试：字体包不存在 (HTTP 404)',
      '[Font] 字体下载失败，5 分 0 秒 后重试：字体包不存在 (HTTP 404)',
      '[Font] 字体下载失败，15 分 0 秒 后重试：字体包不存在 (HTTP 404)',
      '[Font] 字体下载失败，30 分 0 秒 后重试：字体包不存在 (HTTP 404)',
    ])
    // 停止后 ensureReady() 不再重试
    await service.ensureReady()
    expect(transport.requests).toHaveLength(20)
    expect(service.status).toBe('FAILED')
  })

  it('stops hash-class failures after three rounds', async () => {
    const payloads = payloadMap()
    const zipBytes = await makeZip(payloads)
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, Buffer.from('expected-something-else'), files)
    const transport = new FakeTransport().onRequest(() => ({ status: 200, body: zipBytes }))
    const clock = createFakeClock(1_700_000_000)
    const { service } = makeService(tmp, manifestPath, { transport, clock })
    const done = service.ensureReady()
    await vi.waitFor(() => expect(service.status).toBe('BACKOFF'))
    expect(service.error).toBe('字体包 SHA256 校验失败')
    await clock.advance(60)
    await vi.waitFor(() => expect(transport.requests).toHaveLength(2))
    expect(service.status).toBe('BACKOFF')
    await clock.advance(300)
    await vi.waitFor(() => expect(transport.requests).toHaveLength(3))
    await done
    expect(service.status).toBe('FAILED')
    expect(clock.sleepCalls).toBe(2)
  })

  it('stops immediately on a non-retryable failure and never sleeps (differs from Python: no final backoff sleep)', async () => {
    const payloads = payloadMap()
    const zipBytes = await makeZip(payloads)
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, zipBytes, files, GITHUB_ZIP)
    // 403 不可重试，但每个源都会试一遍
    const transport = new FakeTransport().onRequest(() => ({ status: 403, body: Buffer.from('forbidden') }))
    const clock = createFakeClock(1_700_000_000)
    const { service } = makeService(tmp, manifestPath, { transport, clock })
    const done = service.ensureReady()
    await done
    expect(transport.requests).toHaveLength(4)
    expect(service.status).toBe('FAILED')
    expect(service.error).toBe('下载字体包失败 (HTTP 403)')
    expect(clock.sleepCalls).toBe(0)
    expect(service.nextRetryAt).toBe(0)
  })

  it('a custom pack URL that is not https is a config error', async () => {
    const payloads = payloadMap()
    const zipBytes = await makeZip(payloads)
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, zipBytes, files, GITHUB_ZIP)
    const transport = new FakeTransport().onRequest(() => ({ status: 200, body: zipBytes }))
    const { service } = makeService(tmp, manifestPath, { transport, packUrl: 'http://cdn.example.com/fonts.zip' })
    await service.installOnce()
    expect(service.status).toBe('FAILED')
    expect(service.error).toBe('自定义字体包 URL 必须是 https')
    expect(transport.requests).toEqual([])
  })

  it('close() aborts an in-flight download and removes the download directory', async () => {
    const payloads = payloadMap()
    const zipBytes = await makeZip(payloads)
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, zipBytes, files)
    const transport = new FakeTransport().onRequest(() => ({ status: 200, body: zipBytes, delayMs: 60_000 }))
    const { service } = makeService(tmp, manifestPath, { transport })
    const done = service.ensureReady()
    await vi.waitFor(() => expect(transport.requests).toHaveLength(1))
    expect(service.status).toBe('DOWNLOADING')
    await service.close()
    await done
    expect(existsSync(service.downloadDir)).toBe(false)
    expect(REQUIRED.some((name) => existsSync(join(service.fontsDir, name)))).toBe(false)
    // 关闭后不再启动后台循环
    await service.ensureReady()
    expect(transport.requests).toHaveLength(1)
  })
})

describe('FontPackService manual commands (TS additions, not in test_font_pack.py)', () => {
  it('downloadNow is a no-op when download is disabled', async () => {
    const tmp = newTempDir()
    const transport = new FakeTransport()
    const { service } = makeService(tmp, join(tmp, 'missing.json'), { enabled: false, transport })
    expect(await service.downloadNow()).toBe('字体下载已关闭，仅使用本地或系统字体。')
    expect(service.status).toBe('DISABLED')
    expect(transport.requests).toEqual([])
    // 后台循环同样停在 DISABLED
    await service.ensureReady()
    expect(service.status).toBe('DISABLED')
    expect(service.formatStatusText()).toBe(['字体状态：已关闭下载', '资源版本：未知', '已就绪文件：0/5', '原因：已关闭字体下载'].join('\n'))
  })

  it('downloadNow skips the download when the fonts are already ready', async () => {
    const payloads = payloadMap()
    const zipBytes = await makeZip(payloads)
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, zipBytes, files)
    const transport = new FakeTransport().onRequest(() => ({ status: 200, body: zipBytes }))
    const { service } = makeService(tmp, manifestPath, { transport })
    await service.installOnce()
    expect(transport.requests).toHaveLength(1)
    // 已就绪（且数据目录里的安装完整）时不再下载
    expect(await service.downloadNow()).toBe('字体已就绪，无需下载。')
    expect(service.status).toBe('READY')
    expect(service.packVersion).toBe('test-1')
    expect(transport.requests).toHaveLength(1)
  })

  it('downloadNow reports the failure and hands the work back to the background loop', async () => {
    const payloads = payloadMap()
    const zipBytes = await makeZip(payloads)
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, zipBytes, files)
    const transport = new FakeTransport().onRequest(() => ({ status: 500, body: Buffer.from('boom') }))
    const clock = createFakeClock(1_700_000_000)
    const { service } = makeService(tmp, manifestPath, { transport, clock })
    const progress = vi.fn<FontProgressCallback>()
    const text = await service.downloadNow(progress)
    // 手动这一轮的结果立刻返回：此时还没有排定重试时刻，所以没有“下次重试”一行
    expect(text).toBe(
      ['字体状态：等待重试', '资源版本：test-1', '已就绪文件：0/5', '原因：下载字体包失败 (HTTP 500)'].join('\n'),
    )
    expect(progress).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(transport.requests).toHaveLength(2))
    expect(service.status).toBe('BACKOFF')
    expect(service.nextRetryAt).toBe(clock.nowSeconds() + 60)
    await service.close()
    expect(existsSync(service.downloadDir)).toBe(false)
  })

  it('close() also aborts a manual download (downloadNow) in flight', async () => {
    const payloads = payloadMap()
    const zipBytes = await makeZip(payloads)
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, zipBytes, files)
    const transport = new FakeTransport().onRequest(() => ({ status: 200, body: zipBytes, delayMs: 60_000 }))
    const { service } = makeService(tmp, manifestPath, { transport })
    const pending = service.downloadNow()
    await vi.waitFor(() => expect(transport.requests).toHaveLength(1))
    await service.close()
    expect(isAbortError(await pending.catch((error: unknown) => error))).toBe(true)
    expect(existsSync(service.downloadDir)).toBe(false)
    expect(REQUIRED.some((name) => existsSync(join(service.fontsDir, name)))).toBe(false)
  })

  it('clean() removes installed fonts and the local manifest, then resets the status', async () => {
    const payloads = payloadMap()
    const zipBytes = await makeZip(payloads, { prefix: 'fonts/' })
    const files = REQUIRED.map((name) => fileSpec(name, payloads[name]!))
    const tmp = newTempDir()
    const manifestPath = join(tmp, 'manifest.json')
    writeManifest(manifestPath, zipBytes, files)
    const transport = new FakeTransport().onRequest(() => ({ status: 200, body: zipBytes }))
    const { service, resolver } = makeService(tmp, manifestPath, { transport })
    expect(service.clean()).toBe('已清理字体缓存：无需清理')
    await service.installOnce()
    mkdirSync(service.downloadDir, { recursive: true })
    expect(service.clean()).toBe(`已清理字体缓存：${[...REQUIRED, 'manifest.local.json', '.download/'].join('、')}`)
    expect(service.status).toBe('MISSING')
    expect(service.error).toBe('')
    expect(service.packVersion).toBe('')
    expect(existsSync(service.downloadDir)).toBe(false)
    for (const name of REQUIRED) expect(existsSync(join(service.fontsDir, name))).toBe(false)
    expect(existsSync(join(service.fontsDir, 'manifest.local.json'))).toBe(false)
    // 解析缓存已失效：数据目录里不再找得到
    const resolved = resolver.resolveFontPath(REQUIRED[0]!)
    expect(resolved === null || !resolved.startsWith(service.fontsDir)).toBe(true)
  })

  it('status text shows the progress bar while downloading and the bundled pack version', async () => {
    const tmp = newTempDir()
    const bundled = join(tmp, 'bundled')
    mkdirSync(bundled)
    for (const name of REQUIRED) writeFileSync(join(bundled, name), Buffer.from('x'))
    const { service } = makeService(tmp, join(tmp, 'missing.json'), { bundled })
    await service.installOnce()
    expect(service.packVersion).toBe('bundled')
    expect(service.formatStatusText()).toBe(['字体状态：已就绪', '资源版本：bundled', '已就绪文件：5/5'].join('\n'))
    service.status = 'DOWNLOADING'
    service.total = 4 * MIB
    service.downloaded = MIB
    expect(service.formatStatusText().split('\n')[3]).toBe(`${'▓'.repeat(5)}${'░'.repeat(15)} 25% (1.0 MB / 4.0 MB)`)
  })
})
