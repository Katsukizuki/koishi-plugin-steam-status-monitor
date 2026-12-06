/**
 * 后台下载、校验并安装 CJK 字体包（对应原插件 src/infrastructure/fonts/pack_service.py）。
 *
 * 流程与原实现一致：
 * 内置字体齐全 → 就绪；数据目录已有完整安装（manifest.local.json 的版本、大小、SHA 都对得上）→ 就绪；
 * 关闭下载 → DISABLED；否则按清单下载（GitHub Release 先走国内镜像再回退官方），
 * 校验 zip SHA256 → 解压（防 zip-slip）→ 逐文件核对大小与 SHA256 → 逐文件原子替换 → 写 manifest.local.json。
 * 失败后按 60 / 300 / 900 / 1800 / 3600 秒退避重试；404 类累计 5 次、哈希类累计 3 次或任何不可重试的错误后停止自动重试。
 *
 * 与原实现的差别：
 * - 网络与时间全部经由注入的 HttpTransport / Clock / Logger；代理配置在 transport 上，
 *   这里只用 proxy 选项判断“是否配置了代理”（配置后不走国内镜像）。
 * - 原实现用 httpx 流式读取（连接超时 15 秒、读超时 timeout_sec）；HttpTransport 只有整体超时且整体缓冲响应体，
 *   因此这里是一次请求、整体超时 timeoutSec，拿到响应体后再按 64 KiB 分块计数并上报进度。
 *   maxBytes 交给 transport（声明或实际超限都以 too-large 失败），这里另外保留按累计字节数的二次校验。
 * - 后台循环在“不可重试”的失败后立即置为 FAILED 并退出；原实现会先睡一个退避间隔、期间显示“等待重试”，然后才变 FAILED。
 * - close() 同时会中止正在进行的手动下载（downloadNow）；原 aclose() 只取消后台任务。
 * - 解压用 yauzl：它不校验条目 CRC-32（zip 整体 SHA256 与逐文件 SHA256 已覆盖）；文件名解码后按原规则做 zip-slip 检查。
 * - 清单结构不是对象、文件项不是对象、size 不是整数等“形状错误”按不可重试的 manifest 错误上报；
 *   原实现在这些位置抛 AttributeError / ValueError，被当成可重试的通用异常无限退避。
 *
 * 与原 Python 名字的对应：_install_once → installOnce，_stream_download → streamDownload，aclose → close。
 */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { copyFile, mkdir, open, readFile, readdir, rename, rm, statfs, writeFile } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { Readable } from 'node:stream'
import yauzl from 'yauzl'
import type { Entry as ZipEntry, ZipFile } from 'yauzl'
import { createAbortError, isAbortError } from '../../application/ports/clock.js'
import type { Clock } from '../../application/ports/clock.js'
import { pyFixed, pyInt, pyIsDigit, pyStr, pyStrOrEmpty, pyTruthy } from '../../domain/pyCompat.js'
import { FONT_MANIFEST_PATH, FONTS_DIR, REQUIRED_FONT_FILES } from '../assets/paths.js'
import { HttpError } from '../http/client.js'
import type { HttpTransport } from '../http/client.js'
import { formatError, silentLogger } from '../logging/logger.js'
import type { Logger } from '../logging/logger.js'
import { FontResolver } from './resolve.js'

export type FontPackStatus = 'MISSING' | 'CHECKING' | 'READY' | 'DOWNLOADING' | 'BACKOFF' | 'FAILED' | 'DISABLED'

export const STATUS_MISSING: FontPackStatus = 'MISSING'
export const STATUS_CHECKING: FontPackStatus = 'CHECKING'
export const STATUS_READY: FontPackStatus = 'READY'
export const STATUS_DOWNLOADING: FontPackStatus = 'DOWNLOADING'
export const STATUS_BACKOFF: FontPackStatus = 'BACKOFF'
export const STATUS_FAILED: FontPackStatus = 'FAILED'
export const STATUS_DISABLED: FontPackStatus = 'DISABLED'

/** 状态的中文标签（对应 STATUS_LABELS）。 */
export const STATUS_LABELS: Readonly<Record<FontPackStatus, string>> = Object.freeze({
  MISSING: '未下载',
  CHECKING: '检查中',
  READY: '已就绪',
  DOWNLOADING: '下载中',
  BACKOFF: '等待重试',
  FAILED: '失败',
  DISABLED: '已关闭下载',
})

/** 自动重试的退避间隔（秒），用完最后一个后保持不变（对应 _BACKOFF_SECONDS）。 */
export const BACKOFF_SECONDS: readonly number[] = Object.freeze([60, 300, 900, 1800, 3600])
/** 404 类失败累计到这次数后停止自动重试（对应 _MAX_NOT_FOUND_ATTEMPTS）。 */
export const MAX_NOT_FOUND_ATTEMPTS = 5
/** 哈希类失败累计到这次数后停止自动重试（对应 _MAX_HASH_FAILURES）。 */
export const MAX_HASH_FAILURES = 3
/** 单个下载源超时的默认值（秒，对应 _DEFAULT_TIMEOUT_SEC）。 */
export const DEFAULT_TIMEOUT_SEC = 600
/** 清单未写 max_bytes 时的体积上限：80 MiB。 */
export const DEFAULT_MAX_BYTES = 80 * 1024 * 1024
/** GitHub Release 的国内镜像前缀，按顺序尝试（对应 _GITHUB_MIRROR_PREFIXES）。 */
export const GITHUB_MIRROR_PREFIXES: readonly string[] = Object.freeze([
  'https://gh-proxy.com/',
  'https://ghproxy.net/',
  'https://github.akams.cn/',
])

/** 每下载这么多字节上报一次进度（对应 _PROGRESS_CHUNK）。 */
const PROGRESS_CHUNK = 2 * 1024 * 1024
/** 距上次上报超过这么多秒也上报一次（对应 _PROGRESS_INTERVAL）。 */
const PROGRESS_INTERVAL = 2.0
/** 测速样本的时间窗口（秒）：_speed_samples 只保留最近 10 秒。 */
const SPEED_WINDOW_SECONDS = 10
/** 原实现 aiter_bytes(64 * 1024) 的分块大小，按它累计 downloaded。 */
const DOWNLOAD_CHUNK = 64 * 1024
/** 磁盘预检时在“压缩包 + 解压后文件”之外额外预留的空间。 */
const DISK_HEADROOM_BYTES = 16 * 1024 * 1024
/** timeout_sec 的下限：与原实现 max(int(timeout_sec or 600), 10) 一致。 */
const MIN_TIMEOUT_SEC = 10

export type FontPackErrorKind =
  | 'error'
  | 'manifest'
  | 'config'
  | 'disk'
  | 'http'
  | 'http_not_found'
  | 'size'
  | 'hash'
  | 'zip'

/** 字体包错误。retryable = false 的错误会停止自动重试；kind 决定换源、计数与停止策略（对应 FontPackError）。 */
export class FontPackError extends Error {
  readonly retryable: boolean
  readonly kind: FontPackErrorKind

  constructor(
    message: string,
    options: { retryable?: boolean; kind?: FontPackErrorKind; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'FontPackError'
    this.retryable = options.retryable ?? true
    this.kind = options.kind ?? 'error'
  }
}

interface ManifestFile {
  name: string
  sha256: string
  size: number
}

/** 解析后的字体包清单（对应 FontManifest）。 */
export interface FontManifest {
  schemaVersion: number
  packVersion: string
  zipUrl: string
  zipSha256: string
  maxBytes: number
  files: ManifestFile[]
  /** 清单里的 fallback_files：原实现读取后从未使用，这里原样保留。 */
  fallbackFiles: unknown[]
}

/** 下载进度的回调载荷（对应 _emit_progress 组装的 payload）。 */
export interface FontDownloadProgress {
  downloaded: number
  total: number
  /** 预计剩余秒数；算不出来时为 null。 */
  eta: number | null
  bar: string
  etaText: string
  /** true 表示这是收尾时的一次上报（调用方不应再做节流）。 */
  force: boolean
}

export type FontProgressCallback = (progress: FontDownloadProgress) => void | Promise<void>

export interface FontPackSnapshot {
  status: FontPackStatus
  statusLabel: string
  packVersion: string
  readyFiles: number
  totalFiles: number
  error: string
  nextRetryAt: number
  downloaded: number
  total: number
  enabled: boolean
}

export interface FontPackServiceOptions {
  /** 数据目录（对应 data_dir）；字体装在 <dataDir>/fonts。 */
  dataDir: string
  transport: HttpTransport
  clock: Clock
  logger?: Logger
  /**
   * 与渲染层共享的字体解析器。构造时按 dataDir / bundledDir 调用 configure()，
   * 安装成功、清理缓存后调用 invalidate()。不传时服务自建一个，通过 resolver 属性取用。
   */
  resolver?: FontResolver
  /** 是否允许下载（对应 font_download_enabled）。 */
  enabled?: boolean
  /** 自定义字体包地址（对应 font_pack_url）；填写后只使用该 https 地址，不走镜像。 */
  packUrl?: string | null
  /** 是否配置了代理（对应 proxy 的有无）。非空时认为请求会经代理出境，不再使用国内镜像。 */
  proxy?: string | null
  /** 单个下载源的超时秒数（对应 font_download_timeout_sec），最小 10。 */
  timeoutSec?: number | null
  /** 内置字体目录，默认 assets/fonts。 */
  bundledDir?: string | null
  /** 字体包清单路径，默认 assets/fonts/manifest.json。 */
  manifestPath?: string | null
  /** 插件生命周期的取消信号；中止后后台循环不再启动，等同于 close()。 */
  signal?: AbortSignal
  /** 磁盘剩余空间查询（字节），默认取 fs.statfs 的“非特权用户可用”，与 shutil.disk_usage().free 对应。仅测试需要替换。 */
  freeDiskBytes?: (path: string) => Promise<number>
}

interface SplitUrl {
  scheme: string
  netloc: string
  path: string
  query: string
  fragment: string
}

/** Python round()：向偶数舍入。ratio 恰为 .5 时 JS 的 Math.round 远离零，与它不同。 */
function pyRound(value: number): number {
  const floor = Math.floor(value)
  const diff = value - floor
  if (diff > 0.5) return floor + 1
  if (diff < 0.5) return floor
  return floor % 2 === 0 ? floor : floor + 1
}

/** Python `int(value or fallback)`：假值回落 fallback。非整数在原实现抛 ValueError，这里同样回落 fallback。 */
function pyIntOr(value: unknown, fallback: number): number {
  return pyTruthy(value) ? (pyInt(value) ?? fallback) : fallback
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRegularFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile()
}

function isDirectory(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory()
}

function fileSize(path: string): number {
  return statSync(path).size
}

/**
 * 对应 urllib.parse.urlsplit（只取这里用得到的字段）。scheme 小写，其余原样切分；
 * netloc 与 Python 一样保留 userinfo 与端口，所以 github.com:443 不会被当成 github.com。
 * 与 Python 一致：去掉 \t \r \n 与开头的空白 / 控制字符，结尾的空白保留在 path 里。
 */
export function splitUrl(url: string): SplitUrl {
  let text = url.replace(/[\t\r\n]/g, '').replace(/^[\u0000-\u0020]+/, '')
  let scheme = ''
  const colon = text.indexOf(':')
  if (colon > 0 && /^[a-zA-Z]$/.test(text[0]!)) {
    let valid = true
    for (const char of text.slice(1, colon)) {
      if (!/^[a-zA-Z0-9+.-]$/.test(char)) {
        valid = false
        break
      }
    }
    if (valid) {
      scheme = text.slice(0, colon).toLowerCase()
      text = text.slice(colon + 1)
    }
  }
  let netloc = ''
  if (text.startsWith('//')) {
    const rest = text.slice(2)
    const end = rest.search(/[/?#]/)
    netloc = end === -1 ? rest : rest.slice(0, end)
    text = end === -1 ? '' : rest.slice(end)
  }
  let fragment = ''
  const fragmentAt = text.indexOf('#')
  if (fragmentAt !== -1) {
    fragment = text.slice(fragmentAt + 1)
    text = text.slice(0, fragmentAt)
  }
  let query = ''
  const queryAt = text.indexOf('?')
  if (queryAt !== -1) {
    query = text.slice(queryAt + 1)
    text = text.slice(0, queryAt)
  }
  return { scheme, netloc, path: text, query, fragment }
}

function isHttps(url: string): boolean {
  return splitUrl(url).scheme === 'https'
}

function isGithubReleaseUrl(url: string): boolean {
  const parts = splitUrl(url)
  if (parts.scheme !== 'https') return false
  const host = parts.netloc.toLowerCase()
  if (host !== 'github.com' && !host.endsWith('.github.com')) return false
  return parts.path.includes('/releases/download/')
}

/** GitHub Release 先走国内镜像，官方地址兜底。自定义非 GitHub 源不包装（对应 candidate_download_urls）。 */
export function candidateDownloadUrls(url: string | null | undefined, options: { useMirrors?: boolean } = {}): string[] {
  const trimmed = (url ?? '').trim()
  if (!trimmed) return []
  if (options.useMirrors === false || !isGithubReleaseUrl(trimmed)) return [trimmed]
  const seen = new Set<string>()
  const candidates: string[] = []
  for (const prefix of GITHUB_MIRROR_PREFIXES) {
    const mirrored = `${prefix.replace(/\/+$/, '')}/${trimmed}`
    if (!seen.has(mirrored)) {
      seen.add(mirrored)
      candidates.push(mirrored)
    }
  }
  if (!seen.has(trimmed)) candidates.push(trimmed)
  return candidates
}

/** 去掉查询串与片段，日志里只出现它（对应 _safe_url）。 */
export function safeUrl(url: string): string {
  const parts = splitUrl(url)
  if (parts.netloc) return `${parts.scheme}://${parts.netloc}${parts.path}`
  return parts.scheme ? `${parts.scheme}:${parts.path}` : parts.path
}

/** 剩余时间的中文文案（对应 _format_eta）。 */
export function formatEta(seconds: number | null): string {
  if (seconds === null || seconds < 0) return '计算中'
  const whole = Math.trunc(seconds)
  if (whole < 60) return `${whole} 秒`
  const minutes = Math.floor(whole / 60)
  const rest = whole % 60
  if (minutes < 60) return `${minutes} 分 ${rest} 秒`
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
}

/** 进度条文案（对应 format_progress_bar）。total 未知时只报已下载体积。 */
export function formatProgressBar(downloaded: number, total: number | null): string {
  const mib = (bytes: number): string => pyFixed(bytes / (1024 * 1024), 1)
  if (!total) return `已下载 ${mib(downloaded)} MB`
  const ratio = Math.min(Math.max(downloaded / total, 0.0), 1.0)
  const filled = pyRound(ratio * 20)
  const bar = '▓'.repeat(filled) + '░'.repeat(20 - filled)
  return `${bar} ${pyRound(ratio * 100)}% (${mib(downloaded)} MB / ${mib(total)} MB)`
}

/**
 * 读取并校验字体包清单（对应 load_manifest）：
 * 地址必须是 https、SHA256 是 64 位十六进制、文件项有名字与正数大小、5 个必需字体齐全。
 * 任何问题都抛不可重试的 manifest 错误。
 */
export async function loadManifest(path?: string | null): Promise<FontManifest> {
  const manifestPath = path || FONT_MANIFEST_PATH
  if (!isRegularFile(manifestPath)) {
    throw new FontPackError(`字体清单不存在: ${manifestPath}`, { retryable: false, kind: 'manifest' })
  }
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch (error) {
    throw new FontPackError(`字体清单无法解析: ${formatError(error)}`, { retryable: false, kind: 'manifest', cause: error })
  }
  if (!isRecord(raw)) {
    throw new FontPackError('字体清单无法解析: 清单必须是 JSON 对象', { retryable: false, kind: 'manifest' })
  }
  const zipInfo: Record<string, unknown> = isRecord(raw.zip) ? raw.zip : {}
  const files = pyTruthy(raw.files) ? raw.files : []
  if (!Array.isArray(files) || files.length === 0) {
    throw new FontPackError('字体清单缺少 files', { retryable: false, kind: 'manifest' })
  }
  const url = pyStrOrEmpty(zipInfo.url)
  const zipSha256 = pyStrOrEmpty(zipInfo.sha256).toLowerCase()
  if (!isHttps(url)) throw new FontPackError('字体包 URL 必须是 https', { retryable: false, kind: 'manifest' })
  if (zipSha256.length !== 64 || /[^0-9a-f]/.test(zipSha256)) {
    throw new FontPackError('字体包 SHA256 无效', { retryable: false, kind: 'manifest' })
  }
  const names: string[] = []
  for (const item of files) {
    // 文件项不是对象时按“缺名字”处理，与缺名字一样落到“文件项无效”。
    const record: Record<string, unknown> = isRecord(item) ? item : {}
    const name = pyStrOrEmpty(record.name)
    const digest = pyStrOrEmpty(record.sha256).toLowerCase()
    const size = pyIntOr(record.size, 0)
    if (!name || size <= 0 || digest.length !== 64) {
      throw new FontPackError(`字体清单文件项无效: ${name}`, { retryable: false, kind: 'manifest' })
    }
    names.push(name)
  }
  const missing = (REQUIRED_FONT_FILES as readonly string[]).filter((name) => !names.includes(name))
  if (missing.length) {
    throw new FontPackError(`字体清单缺少必需文件: ${missing.join(', ')}`, { retryable: false, kind: 'manifest' })
  }
  return {
    schemaVersion: pyIntOr(raw.schema_version, 1),
    packVersion: pyStrOrEmpty(raw.pack_version),
    zipUrl: url,
    zipSha256,
    maxBytes: pyIntOr(zipInfo.max_bytes, DEFAULT_MAX_BYTES),
    files: files.map((item) => {
      const record = item as Record<string, unknown>
      return { name: pyStr(record.name), sha256: pyStr(record.sha256).toLowerCase(), size: pyIntOr(record.size, 0) }
    }),
    fallbackFiles: Array.isArray(raw.fallback_files) ? raw.fallback_files : [],
  }
}

async function defaultFreeDiskBytes(path: string): Promise<number> {
  const usage = await statfs(path)
  return usage.bavail * usage.bsize
}

async function sha256File(path: string): Promise<string> {
  const digest = createHash('sha256')
  await new Promise<void>((resolvePromise, reject) => {
    const stream = createReadStream(path, { highWaterMark: 1024 * 1024 })
    stream.on('data', (chunk: Buffer | string) => digest.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolvePromise())
  })
  return digest.digest('hex')
}

async function writeAll(handle: FileHandle, chunk: Buffer): Promise<void> {
  let offset = 0
  while (offset < chunk.length) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset)
    if (bytesWritten <= 0) throw new Error('写入字体包失败: 没有写入任何字节')
    offset += bytesWritten
  }
}

/** 按 os.walk 的顺序列出目录下的全部文件：先当前目录的文件，再逐个进入子目录。 */
async function walkFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true })
  const files: string[] = []
  const directories: string[] = []
  for (const entry of entries) {
    const full = join(root, entry.name)
    if (entry.isDirectory()) directories.push(full)
    else files.push(full)
  }
  for (const directory of directories) files.push(...(await walkFiles(directory)))
  return files
}

interface LoopRun {
  readonly controller: AbortController
  done: Promise<void>
}

/** downloadNow 正在进行的一次安装；close() 时中止并等它收尾。 */
interface ManualInstall {
  readonly controller: AbortController
  readonly done: Promise<void>
}

export class FontPackService {
  readonly dataDir: string
  readonly fontsDir: string
  readonly downloadDir: string
  readonly localManifestPath: string
  readonly proxy: string | null
  readonly enabled: boolean
  readonly packUrlOverride: string
  readonly timeoutSec: number
  readonly bundledDir: string
  readonly manifestPath: string
  readonly resolver: FontResolver

  status: FontPackStatus = STATUS_MISSING
  error = ''
  packVersion = ''
  nextRetryAt = 0
  downloaded = 0
  total = 0

  private readonly transport: HttpTransport
  private readonly clock: Clock
  private readonly logger: Logger
  private readonly freeDiskBytes: (path: string) => Promise<number>
  private readonly lifecycleSignal: AbortSignal | undefined
  /** close() 之后不再启动后台循环：热重载后旧实例保持停止状态。 */
  private closed = false
  /** 后台循环的当前一轮；null 表示没有在跑。 */
  private loop: LoopRun | null = null
  /** downloadNow 正在进行的安装；close() 时一并中止并等待它结束。 */
  private manualInstall: ManualInstall | null = null
  private lock: Promise<void> = Promise.resolve()
  private retryIndex = 0
  private notFoundCount = 0
  private hashFailCount = 0
  private stopUntilManual = false
  private progressCb: FontProgressCallback | null = null
  private speedSamples: [number, number][] = []

  constructor(options: FontPackServiceOptions) {
    this.dataDir = options.dataDir
    this.fontsDir = join(options.dataDir, 'fonts')
    this.downloadDir = join(this.fontsDir, '.download')
    this.localManifestPath = join(this.fontsDir, 'manifest.local.json')
    this.proxy = options.proxy ?? null
    this.enabled = options.enabled ?? true
    this.packUrlOverride = (options.packUrl ?? '').trim()
    this.timeoutSec = Math.max(pyIntOr(options.timeoutSec, DEFAULT_TIMEOUT_SEC), MIN_TIMEOUT_SEC)
    this.bundledDir = options.bundledDir || FONTS_DIR
    this.manifestPath = options.manifestPath || FONT_MANIFEST_PATH
    this.transport = options.transport
    this.clock = options.clock
    this.logger = options.logger ?? silentLogger
    this.freeDiskBytes = options.freeDiskBytes ?? defaultFreeDiskBytes
    this.lifecycleSignal = options.signal
    this.resolver = options.resolver ?? new FontResolver({ logger: this.logger, bundledDir: this.bundledDir })
    mkdirSync(this.fontsDir, { recursive: true })
    // 对应构造函数末尾的 configure_font_resolver(data_dir, self.bundled_dir)
    this.resolver.configure(this.dataDir, this.bundledDir)
  }

  /** 当前状态快照（对应 snapshot）。 */
  snapshot(): FontPackSnapshot {
    const ready = this.readyFileCount()
    return {
      status: this.status,
      statusLabel: STATUS_LABELS[this.status] ?? this.status,
      packVersion: this.packVersion,
      readyFiles: ready,
      totalFiles: REQUIRED_FONT_FILES.length,
      error: this.error,
      nextRetryAt: this.nextRetryAt,
      downloaded: this.downloaded,
      total: this.total,
      enabled: this.enabled,
    }
  }

  /** /steam fonts 输出的状态文本（对应 format_status_text）。 */
  formatStatusText(): string {
    const snap = this.snapshot()
    const lines = [
      `字体状态：${snap.statusLabel}`,
      `资源版本：${snap.packVersion || '未知'}`,
      `已就绪文件：${snap.readyFiles}/${snap.totalFiles}`,
    ]
    if (snap.status === STATUS_DOWNLOADING && snap.total) {
      lines.push(formatProgressBar(snap.downloaded, snap.total))
    }
    if (snap.error) lines.push(`原因：${snap.error}`)
    if (snap.status === STATUS_BACKOFF && snap.nextRetryAt) {
      const remain = Math.max(Math.trunc(snap.nextRetryAt - this.clock.nowSeconds()), 0)
      lines.push(`下次重试：${formatEta(remain)}`)
    }
    return lines.join('\n')
  }

  /** 启动（或复用在跑的）后台安装循环（对应 ensure_ready）。返回的 Promise 在循环结束时完成，不会 reject。 */
  ensureReady(): Promise<void> {
    if (this.loop) return this.loop.done
    if (this.closed || this.lifecycleSignal?.aborted) return Promise.resolve()
    const controller = new AbortController()
    const record: LoopRun = { controller, done: Promise.resolve() }
    this.loop = record
    const unlink = this.linkSignal(controller, this.lifecycleSignal)
    record.done = this.runLoop(controller.signal)
      .catch((error: unknown) => {
        // installOnce 自己吞掉除取消外的全部异常；走到这里的是循环本身的意外错误。
        this.logger.error(`[Font] 字体包后台任务异常退出: ${formatError(error)}`)
      })
      .finally(() => {
        unlink()
        if (this.loop === record) this.loop = null
      })
    return record.done
  }

  /**
   * 手动下载（/steam fonts download，对应 download_now）：强制重新安装一次，
   * 失败后重新交给后台循环退避重试。返回给用户看的状态文本。
   */
  async downloadNow(progressCb: FontProgressCallback | null = null, signal?: AbortSignal): Promise<string> {
    if (!this.enabled) {
      this.status = STATUS_DISABLED
      return '字体下载已关闭，仅使用本地或系统字体。'
    }
    if (this.status === STATUS_READY && (await this.localComplete())) return '字体已就绪，无需下载。'
    this.stopUntilManual = false
    this.retryIndex = 0
    this.nextRetryAt = 0
    this.progressCb = progressCb
    // 对应 self._task.cancel() + await self._task
    const running = this.loop
    if (running) {
      running.controller.abort(createAbortError('手动下载'))
      await running.done
    }
    const controller = new AbortController()
    const unlink = this.linkSignal(controller, signal)
    const manual: ManualInstall = { controller, done: this.installOnce(true, controller.signal) }
    this.manualInstall = manual
    try {
      await manual.done
    } finally {
      unlink()
      this.progressCb = null
      if (this.manualInstall === manual) this.manualInstall = null
    }
    if (this.status === STATUS_READY) return this.formatStatusText()
    this.ensureReady()
    return this.formatStatusText()
  }

  /** 删除已安装的字体、本地清单与下载目录（/steam fonts clean，对应 clean）。 */
  clean(): string {
    const removed: string[] = []
    for (const name of REQUIRED_FONT_FILES) {
      const path = join(this.fontsDir, name)
      if (isRegularFile(path)) {
        rmSync(path)
        removed.push(name)
      }
    }
    if (isRegularFile(this.localManifestPath)) {
      rmSync(this.localManifestPath)
      removed.push('manifest.local.json')
    }
    if (isDirectory(this.downloadDir)) {
      this.removeDirectoryQuietly(this.downloadDir)
      removed.push('.download/')
    }
    this.resolver.invalidate()
    this.status = STATUS_MISSING
    this.error = ''
    this.packVersion = ''
    return `已清理字体缓存：${removed.length ? removed.join('、') : '无需清理'}`
  }

  /**
   * 插件卸载时调用（对应 aclose）：停掉后台循环、中止并等待手动下载、清理下载目录。
   * 与原实现的差别：关闭后 ensureReady() 不再启动新的循环（原 aclose 之后仍可重新 ensure_ready）。
   */
  async close(): Promise<void> {
    this.closed = true
    const running = this.loop
    if (running) {
      running.controller.abort(createAbortError('字体服务已关闭'))
      await running.done
    }
    const manual = this.manualInstall
    if (manual) {
      manual.controller.abort(createAbortError('字体服务已关闭'))
      await manual.done.catch(() => {})
    }
    this.cleanupDownloadDir()
  }

  /** 执行一轮检查与安装（对应 _install_once）。force = true 时跳过“本地已完整”的短路。 */
  installOnce(force = false, signal?: AbortSignal): Promise<void> {
    return this.withLock(() => this.installOnceLocked(force, signal))
  }

  /**
   * 下载单个源到 dest（对应 _stream_download）。状态码映射与体积上限在这里处理；
   * 网络错误转成可重试的 http 错误，取消原样抛出。测试里替换这一步来模拟下载结果。
   */
  async streamDownload(url: string, dest: string, maxBytes: number, signal?: AbortSignal): Promise<void> {
    // 原实现写的是 last_progress = 0.0，但 time.monotonic() 是开机以来的秒数（远大于 2），
    // 所以“距上次上报 ≥ 2 秒”在第一块就成立、必然上报一次。这里的单调时钟从进程启动计，
    // 插件在启动后 2 秒内加载时不成立；初值取 -PROGRESS_INTERVAL，保持“第一块就上报”的行为。
    let lastProgress = -PROGRESS_INTERVAL
    let lastBytes = 0
    try {
      const response = await this.transport.request<Buffer>(
        { url, method: 'GET', timeoutMs: this.timeoutSec * 1000, followRedirects: true, maxBytes },
        signal,
      )
      if (response.status === 404 || response.status === 410) {
        throw new FontPackError(`字体包不存在 (HTTP ${response.status})`, { retryable: true, kind: 'http_not_found' })
      }
      if (response.status >= 400) {
        const retryable =
          response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500
        throw new FontPackError(`下载字体包失败 (HTTP ${response.status})`, { retryable, kind: 'http' })
      }
      const contentLength = response.headers['content-length']
      this.total = contentLength && pyIsDigit(contentLength) ? (pyInt(contentLength) ?? 0) : 0
      if (this.total && this.total > maxBytes) {
        throw new FontPackError('字体包超过体积上限', { retryable: false, kind: 'size' })
      }
      // transport 默认返回 Buffer；兼容返回字符串的假实现。
      const body = Buffer.isBuffer(response.data) ? response.data : Buffer.from(response.data as string)
      const handle = await open(dest, 'w')
      try {
        for (let offset = 0; offset < body.length; offset += DOWNLOAD_CHUNK) {
          const chunk = body.subarray(offset, Math.min(offset + DOWNLOAD_CHUNK, body.length))
          this.downloaded += chunk.length
          if (this.downloaded > maxBytes) {
            throw new FontPackError('字体包超过体积上限', { retryable: false, kind: 'size' })
          }
          await writeAll(handle, chunk)
          const now = this.monotonicSeconds()
          if (this.downloaded - lastBytes >= PROGRESS_CHUNK || now - lastProgress >= PROGRESS_INTERVAL) {
            lastBytes = this.downloaded
            lastProgress = now
            await this.emitProgress(false)
          }
        }
      } finally {
        await handle.close()
      }
      await this.emitProgress(true)
    } catch (error) {
      const fontError = this.toFontPackError(error)
      if (fontError) {
        if (existsSync(dest)) rmSync(dest, { force: true })
        throw fontError
      }
      throw error
    }
  }

  private linkSignal(controller: AbortController, source: AbortSignal | undefined): () => void {
    if (!source) return () => {}
    const onAbort = (): void => controller.abort(source.reason)
    if (source.aborted) onAbort()
    else source.addEventListener('abort', onAbort, { once: true })
    return () => source.removeEventListener('abort', onAbort)
  }

  private monotonicSeconds(): number {
    return this.clock.monotonicMs() / 1000
  }

  /** HttpError → FontPackError：超限 → size；超时 / 网络 / 代理 → 可重试的 http；取消与其它（如无效地址）保持通用异常。 */
  private toFontPackError(error: unknown): FontPackError | null {
    if (error instanceof FontPackError) return error
    if (!(error instanceof HttpError)) return null
    if (error.kind === 'too-large') {
      return new FontPackError('字体包超过体积上限', { retryable: false, kind: 'size', cause: error })
    }
    // 文案沿用原实现的“异常类名”：httpx 的读超时 / 代理错误 / 连接错误
    if (error.kind === 'timeout' || error.kind === 'network' || error.kind === 'proxy') {
      const exceptionName = error.kind === 'timeout' ? 'ReadTimeout' : error.kind === 'proxy' ? 'ProxyError' : 'ConnectError'
      return new FontPackError(`下载字体包网络错误: ${exceptionName}`, { retryable: true, kind: 'http', cause: error })
    }
    return null
  }

  private async withLock<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.lock
    let release!: () => void
    this.lock = new Promise<void>((resolvePromise) => {
      release = resolvePromise
    })
    await previous
    try {
      return await task()
    } finally {
      release()
    }
  }

  private async runLoop(signal: AbortSignal): Promise<void> {
    try {
      for (;;) {
        if (this.stopUntilManual) {
          this.status = STATUS_FAILED
          return
        }
        await this.installOnce(false, signal)
        if (this.status === STATUS_READY || this.status === STATUS_DISABLED) return
        // 与原实现的差别：不可重试的失败立即停在 FAILED。原实现没有这一行，会先把状态改成 BACKOFF、
        // 睡一个退避间隔（并打印“N 秒后重试”），醒来后才在循环顶部变成 FAILED。
        if (this.stopUntilManual) {
          this.status = STATUS_FAILED
          return
        }
        const delay = BACKOFF_SECONDS[Math.min(this.retryIndex, BACKOFF_SECONDS.length - 1)]!
        this.retryIndex += 1
        this.status = STATUS_BACKOFF
        this.nextRetryAt = this.clock.nowSeconds() + delay
        this.logger.warn(`[Font] 字体下载失败，${formatEta(delay)} 后重试：${this.error}`)
        await this.clock.sleep(delay * 1000, signal)
      }
    } catch (error) {
      this.cleanupDownloadDir()
      if (!isAbortError(error)) throw error
    }
  }

  private async installOnceLocked(force: boolean, signal: AbortSignal | undefined): Promise<void> {
    this.status = STATUS_CHECKING
    this.error = ''
    try {
      if (this.resolver.bundledFontsComplete(this.bundledDir)) {
        this.status = STATUS_READY
        this.packVersion = 'bundled'
        this.resolver.invalidate()
        this.logger.info('[Font] 使用仓库内置字体，跳过下载')
        return
      }
      if (!force && (await this.localComplete())) {
        this.status = STATUS_READY
        this.resolver.invalidate()
        this.logger.info('[Font] 数据目录字体已就绪，跳过下载')
        return
      }
      if (!this.enabled) {
        this.status = STATUS_DISABLED
        this.error = '已关闭字体下载'
        return
      }
      const manifest = await loadManifest(this.manifestPath)
      this.packVersion = manifest.packVersion
      const url = this.packUrlOverride || manifest.zipUrl
      if (this.packUrlOverride && !isHttps(this.packUrlOverride)) {
        throw new FontPackError('自定义字体包 URL 必须是 https', { retryable: false, kind: 'config' })
      }
      await this.checkDiskSpace(manifest)
      await this.downloadAndInstall(manifest, url, { useMirrors: !this.packUrlOverride && !this.proxy }, signal)
      this.status = STATUS_READY
      this.error = ''
      this.retryIndex = 0
      this.notFoundCount = 0
      this.hashFailCount = 0
      this.resolver.invalidate()
      this.logger.info(`[Font] 字体包安装完成 version=${manifest.packVersion}`)
    } catch (error) {
      if (isAbortError(error)) {
        this.cleanupDownloadDir()
        throw error
      }
      if (error instanceof FontPackError) {
        this.error = error.message
        this.handleFailure(error)
        return
      }
      this.error = formatError(error)
      this.status = STATUS_FAILED
      this.logger.warn(`[Font] 字体安装异常: ${this.error}`)
    }
  }

  /** 按 kind 累计 404 / 哈希类失败；达到上限或不可重试时停止自动重试（对应 _handle_failure）。 */
  private handleFailure(error: FontPackError): void {
    if (error.kind === 'http_not_found') {
      this.notFoundCount += 1
      if (this.notFoundCount >= MAX_NOT_FOUND_ATTEMPTS) this.stopUntilManual = true
    }
    if (error.kind === 'hash') {
      this.hashFailCount += 1
      if (this.hashFailCount >= MAX_HASH_FAILURES) this.stopUntilManual = true
    }
    if (!error.retryable) this.stopUntilManual = true
    this.status = this.stopUntilManual ? STATUS_FAILED : STATUS_BACKOFF
    this.logger.warn(`[Font] ${error.message}`)
  }

  /** 数据目录是否已装好当前版本的字体包（对应 _local_complete）。清单读不出来时退化为“5 个文件都在”。 */
  private async localComplete(): Promise<boolean> {
    let manifest: FontManifest
    try {
      manifest = await loadManifest(this.manifestPath)
    } catch (error) {
      if (error instanceof FontPackError) return this.filesExist()
      throw error
    }
    this.packVersion = manifest.packVersion
    const local = await this.readLocalManifest()
    if (Object.keys(local).length === 0 || local.pack_version !== manifest.packVersion) return false
    const files = isRecord(local.files) ? local.files : {}
    for (const item of manifest.files) {
      const path = join(this.fontsDir, item.name)
      if (!isRegularFile(path)) return false
      if (fileSize(path) !== item.size) return false
      const entry = files[item.name]
      const recorded: Record<string, unknown> = isRecord(entry) ? entry : {}
      if (pyIntOr(recorded.size, 0) !== item.size) return false
      if (pyStrOrEmpty(recorded.sha256).toLowerCase() !== item.sha256) return false
    }
    return true
  }

  private filesExist(): boolean {
    return (REQUIRED_FONT_FILES as readonly string[]).every((name) => isRegularFile(join(this.fontsDir, name)))
  }

  /** 5 个必需字体里已就绪（内置或数据目录存在）的个数（对应 _ready_file_count）。 */
  private readyFileCount(): number {
    let count = 0
    for (const name of REQUIRED_FONT_FILES) {
      if (isRegularFile(join(this.bundledDir, name)) || isRegularFile(join(this.fontsDir, name))) count += 1
    }
    return count
  }

  private async readLocalManifest(): Promise<Record<string, unknown>> {
    if (!isRegularFile(this.localManifestPath)) return {}
    try {
      const parsed: unknown = JSON.parse(await readFile(this.localManifestPath, 'utf8'))
      // 与原实现的差别：内容不是 JSON 对象时按空清单处理（重新下载）。
      // 原实现对 list / number 调用 .get 会抛 AttributeError，被当成可重试的通用异常。
      return isRecord(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }

  private async writeLocalManifest(manifest: FontManifest): Promise<void> {
    const files: Record<string, { sha256: string; size: number }> = {}
    for (const item of manifest.files) files[item.name] = { sha256: item.sha256, size: item.size }
    const payload = { pack_version: manifest.packVersion, installed_at: this.clock.nowSeconds(), files }
    const tmp = `${this.localManifestPath}.tmp`
    await writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8')
    await rename(tmp, this.localManifestPath)
  }

  /** 下载前的磁盘预检：压缩包上限 + 文件总大小 + 16 MiB（对应 _check_disk_space）。 */
  private async checkDiskSpace(manifest: FontManifest): Promise<void> {
    const filesSize = manifest.files.reduce((sum, item) => sum + item.size, 0)
    const needed = manifest.maxBytes + filesSize + DISK_HEADROOM_BYTES
    let free: number
    try {
      free = await this.freeDiskBytes(this.fontsDir)
    } catch (error) {
      throw new FontPackError(`无法检查磁盘空间: ${formatError(error)}`, { retryable: false, kind: 'disk', cause: error })
    }
    if (free < needed) {
      throw new FontPackError(`磁盘空间不足，需要约 ${pyFixed(needed / (1024 * 1024), 0)} MB`, {
        retryable: false,
        kind: 'disk',
      })
    }
  }

  /** 逐个源尝试：下载 → 校验 zip → 解压 → 核对 → 落盘 → 写本地清单（对应 _download_and_install）。 */
  private async downloadAndInstall(
    manifest: FontManifest,
    url: string,
    options: { useMirrors: boolean },
    signal: AbortSignal | undefined,
  ): Promise<void> {
    this.status = STATUS_DOWNLOADING
    await mkdir(this.downloadDir, { recursive: true })
    const partPath = join(this.downloadDir, 'fonts.zip.part')
    const extractDir = join(this.downloadDir, 'extract')
    const candidates = candidateDownloadUrls(url, { useMirrors: options.useMirrors })
    if (candidates.length === 0) {
      throw new FontPackError('没有可用的字体包下载地址', { retryable: false, kind: 'config' })
    }
    let lastError: FontPackError | null = null
    try {
      for (const [index, candidate] of candidates.entries()) {
        this.downloaded = 0
        this.total = 0
        this.speedSamples = [[this.monotonicSeconds(), 0]]
        await rm(extractDir, { recursive: true, force: true })
        await mkdir(extractDir, { recursive: true })
        await rm(partPath, { force: true })
        try {
          this.logger.info(`[Font] 开始下载字体包 (${index + 1}/${candidates.length}) ${safeUrl(candidate)}`)
          await this.streamDownload(candidate, partPath, manifest.maxBytes, signal)
          const digest = await sha256File(partPath)
          if (digest !== manifest.zipSha256) {
            throw new FontPackError('字体包 SHA256 校验失败', { retryable: true, kind: 'hash' })
          }
          await this.extractZip(partPath, extractDir, signal)
          const installed = await this.collectExtractedFiles(extractDir, manifest)
          await this.verifyExtracted(installed, manifest)
          await this.commitFiles(installed, manifest)
          await this.writeLocalManifest(manifest)
          return
        } catch (error) {
          if (isAbortError(error)) throw error
          if (!(error instanceof FontPackError)) throw error
          lastError = error
          this.logger.warn(`[Font] 字体包源失败 ${safeUrl(candidate)}：${error.message}`)
          if (error.kind === 'disk' || error.kind === 'config' || error.kind === 'manifest') throw error
        }
      }
      if (lastError) throw lastError
      throw new FontPackError('没有可用的字体包下载地址', { retryable: false, kind: 'config' })
    } finally {
      this.cleanupDownloadDir()
    }
  }

  private async emitProgress(force: boolean): Promise<void> {
    const now = this.monotonicSeconds()
    this.speedSamples.push([now, this.downloaded])
    const cutoff = now - SPEED_WINDOW_SECONDS
    const recent = this.speedSamples.filter((item) => item[0] >= cutoff)
    this.speedSamples = recent.length > 0 ? recent : this.speedSamples.slice(-2)
    let eta: number | null = null
    if (this.total && this.speedSamples.length >= 2) {
      const [t0, b0] = this.speedSamples[0]!
      const elapsed = now - t0
      const gained = this.downloaded - b0
      if (elapsed > 0 && gained > 0) {
        const speed = gained / elapsed
        eta = speed ? Math.max(this.total - this.downloaded, 0) / speed : null
      }
    }
    const payload: FontDownloadProgress = {
      downloaded: this.downloaded,
      total: this.total,
      eta,
      bar: formatProgressBar(this.downloaded, this.total),
      etaText: formatEta(eta),
      force,
    }
    if (!this.progressCb) return
    try {
      await this.progressCb(payload)
    } catch (error) {
      this.logger.warn(`[Font] 更新下载进度失败: ${formatError(error)}`)
    }
  }

  /**
   * 解压 zip：每个文件条目以“文件名”落到 extractDir 下（同名后出现的覆盖先出现的）。
   * yauzl 以 lazyEntries 逐条读取，条目之间检查取消信号，便于 close() 及时中断。
   */
  private extractZip(zipPath: string, extractDir: string, signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false
      let opened: ZipFile | null = null
      const succeed = (): void => {
        if (settled) return
        settled = true
        resolve()
      }
      const fail = (error: unknown): void => {
        if (settled) return
        settled = true
        opened?.close()
        reject(error)
      }
      yauzl.open(zipPath, { lazyEntries: true, autoClose: true, decodeStrings: false }, (error, zipfile) => {
        if (error) {
          fail(this.toZipOpenError(error))
          return
        }
        opened = zipfile
        zipfile.on('error', (zipError: Error) => fail(this.toZipOpenError(zipError)))
        zipfile.on('end', () => succeed())
        zipfile.on('entry', (entry: ZipEntry) => {
          void this.extractEntry(zipfile, entry, extractDir, signal).then(
            () => {
              if (!settled) zipfile.readEntry()
            },
            (entryError: unknown) => fail(entryError),
          )
        })
        zipfile.readEntry()
      })
    })
  }

  /** 打开 / 读目录阶段的错误：文件系统错误原样抛出（对应 FileNotFoundError 等通用异常），其余按“不是有效 zip”。 */
  private toZipOpenError(error: unknown): unknown {
    if (error instanceof FontPackError) return error
    if (typeof (error as NodeJS.ErrnoException | null)?.code === 'string') return error
    return new FontPackError('字体包不是有效 zip', { retryable: true, kind: 'zip', cause: error })
  }

  /** 解压单个条目到 extractDir/<文件名>，解压前做 zip-slip 检查（对应 _extract_zip 的循环体）。 */
  private async extractEntry(
    zipfile: ZipFile,
    entry: ZipEntry,
    extractDir: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (signal?.aborted) throw createAbortError(signal.reason)
    // yauzl 以 decodeStrings:false 打开，文件名在这里按它自己的方式解码，再套用原实现的检查。
    // （yauzl 自带的校验会直接拒绝反斜杠、盘符开头的名字并以 error 事件上报：既拿不到条目名，
    //   也无法区分“非法路径”与“坏 zip”；原实现把反斜杠当斜杠、只取文件名，这些条目是允许的。）
    const name = yauzl
      .getFileNameLowLevel(entry.generalPurposeBitFlag, entry.fileNameRaw, entry.extraFields, false)
      .replace(/\\/g, '/')
    // 目录条目：zipfile 的 is_dir() 就是按结尾斜杠判断
    if (name.endsWith('/')) return
    const parts = name.split('/')
    // 原实现还检查了 name.startswith("\\")，但反斜杠已被替换成斜杠，恒为假；".." 也同时查了两次。
    if (name.startsWith('/') || parts.includes('..')) {
      throw new FontPackError('字体包包含非法路径', { retryable: false, kind: 'zip' })
    }
    const root = resolve(extractDir)
    const target = join(root, basename(name))
    // 只取文件名后目标必然在解压目录内；保留原实现的包含性检查作为纵深防御。
    if (target !== root && !target.startsWith(root + sep)) {
      throw new FontPackError('字体包包含非法路径', { retryable: false, kind: 'zip' })
    }
    const source = await new Promise<Readable>((resolveStream, rejectStream) => {
      zipfile.openReadStream(entry, (streamError, stream) => {
        if (streamError || !stream) {
          rejectStream(new FontPackError('字体包不是有效 zip', { retryable: true, kind: 'zip', cause: streamError }))
          return
        }
        resolveStream(stream)
      })
    })
    await pipeline(source, createWriteStream(target), { signal })
  }

  /** 在解压结果里按文件名（不分大小写）找出清单要求的文件（对应 _collect_extracted_files）。 */
  private async collectExtractedFiles(extractDir: string, manifest: FontManifest): Promise<Map<string, string>> {
    const found = new Map<string, string>()
    const wanted = new Map(manifest.files.map((item) => [item.name.toLowerCase(), item.name] as const))
    for (const file of await walkFiles(extractDir)) {
      const canonical = wanted.get(basename(file).toLowerCase())
      if (canonical === undefined) continue
      found.set(canonical, file)
    }
    const missing = manifest.files.map((item) => item.name).filter((name) => !found.has(name))
    if (missing.length) {
      throw new FontPackError(`字体包缺少文件: ${missing.join(', ')}`, { retryable: true, kind: 'zip' })
    }
    return found
  }

  /** 逐文件核对大小与 SHA256（对应 _verify_extracted）。 */
  private async verifyExtracted(installed: ReadonlyMap<string, string>, manifest: FontManifest): Promise<void> {
    for (const item of manifest.files) {
      const path = installed.get(item.name)
      if (path === undefined) throw new Error(`KeyError: '${item.name}'`)
      if (fileSize(path) !== item.size) {
        throw new FontPackError(`${item.name} 大小不匹配`, { retryable: true, kind: 'hash' })
      }
      const digest = await sha256File(path)
      if (digest !== item.sha256) {
        throw new FontPackError(`${item.name} SHA256 校验失败`, { retryable: true, kind: 'hash' })
      }
    }
  }

  /** 逐文件经 .tmp + rename 原子替换到字体目录（对应 _commit_files）。 */
  private async commitFiles(installed: ReadonlyMap<string, string>, manifest: FontManifest): Promise<void> {
    await mkdir(this.fontsDir, { recursive: true })
    for (const item of manifest.files) {
      const src = installed.get(item.name)
      if (src === undefined) throw new Error(`KeyError: '${item.name}'`)
      const dest = join(this.fontsDir, item.name)
      const tmp = `${dest}.tmp`
      await copyFile(src, tmp)
      await rename(tmp, dest)
    }
  }

  /** 删除下载目录，失败忽略（对应 _cleanup_download_dir 的 rmtree(ignore_errors=True)）。 */
  private cleanupDownloadDir(): void {
    if (isDirectory(this.downloadDir)) this.removeDirectoryQuietly(this.downloadDir)
  }

  /** 对应 shutil.rmtree(path, ignore_errors=True)；Windows 上文件句柄尚未释放时会短暂失败，所以带重试。 */
  private removeDirectoryQuietly(path: string): void {
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // ignore_errors=True
    }
  }
}
