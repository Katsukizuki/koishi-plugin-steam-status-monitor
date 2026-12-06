/**
 * 媒体缓存（头像 / 头像框 / 封面）的测试，逐条移植自原插件 tests/unit/test_avatar_download.py。
 *
 * 与原测试的差别只在手段上：原测试把 httpx.AsyncClient patch 成 _FakeClient，这里注入按脚本返回的假 HttpTransport；
 * “没有创建过 httpx 客户端”（_FakeClient.instances == []）对应“没有发出过请求”。
 *
 * 末尾另有几组 TS 新增的用例（标题里注明 not in test_avatar_download.py），覆盖原插件没有单测的
 * 头像缓存规则、头像框解析、竖版封面的 Steam / SteamGridDB 流程与回退。期望值按 game_start.py / steam_cover.py
 * 的行为推写，其中 URL 编码、md5、查询串的期望值对照真实 Python 的输出核对过。
 * 全程不访问真实网络。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { createAbortError, isAbortError, systemClock } from '../../src/application/ports/clock.js'
import type { Clock } from '../../src/application/ports/clock.js'
import { MediaCache, pyQuote, STEAM_STORE_ASSET_BASE } from '../../src/infrastructure/assets/media.js'
import type { MediaCacheOptions } from '../../src/infrastructure/assets/media.js'
import { IMAGES_DIR } from '../../src/infrastructure/assets/paths.js'
import { HttpError } from '../../src/infrastructure/http/client.js'
import type { HttpRequest, HttpResponse, HttpTransport } from '../../src/infrastructure/http/client.js'
import { silentLogger } from '../../src/infrastructure/logging/logger.js'
import type { Logger } from '../../src/infrastructure/logging/logger.js'

const AVATAR_URL = 'https://cdn.example/avatar.jpg'
const HEADER_URL = 'https://cdn.example/header.jpg'
const MISSING_COVER = join(IMAGES_DIR, 'missingcover.jpg')
const DAY_MS = 24 * 3600 * 1000

// ---- 临时目录 ----
const tempDirs: string[] = []
const newTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'ssm-media-'))
  tempDirs.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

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

  get urls(): string[] {
    return this.requests.map((request) => request.url)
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

// 文件新旧程度用真实 mtime 判断；nowSeconds 供内存缓存（头像框地址）的测试推进
function createClock(nowSeconds: () => number): Clock {
  return {
    nowSeconds,
    nowMs: () => Date.now(),
    monotonicMs: () => performance.now(),
    nowDate: () => new Date(),
    sleep: (ms, signal) => systemClock.sleep(ms, signal),
  }
}

function makeMedia(
  tmp: string,
  transport: FakeTransport,
  overrides: Partial<Omit<MediaCacheOptions, 'dataDir' | 'transport'>> = {},
): MediaCache {
  return new MediaCache({ dataDir: tmp, transport, clock: overrides.clock ?? systemClock, logger: silentLogger, ...overrides })
}

async function ageFile(path: string, ageMs: number): Promise<void> {
  const past = new Date(Date.now() - ageMs)
  await utimes(path, past, past)
}

describe('AvatarDownloadTests (ported from test_avatar_download.py)', () => {
  // 对应 _FakeClient.get：appdetails 返回 JSON，其它地址返回 b"ok"
  const fakeTransport = (): FakeTransport =>
    new FakeTransport().onRequest((request) =>
      request.url.includes('appdetails')
        ? { body: { 10: { data: { header_image: HEADER_URL } } } }
        : { body: Buffer.from('ok') },
    )

  it('test_get_avatar_path_downloads_with_async_client', async () => {
    const tmp = newTempDir()
    const transport = fakeTransport()
    const media = makeMedia(tmp, transport)
    const path = await media.getAvatarPath('s1', AVATAR_URL)
    expect(existsSync(path!)).toBe(true)
    expect(readFileSync(path!)).toEqual(Buffer.from('ok'))
    expect(transport.urls).toEqual([AVATAR_URL])
  })

  it('test_cached_avatar_skips_network', async () => {
    const tmp = newTempDir()
    const cached = join(tmp, 'avatars')
    mkdirSync(cached)
    const avatar = join(cached, 's1.jpg')
    writeFileSync(avatar, Buffer.from('cached'))
    const transport = fakeTransport()
    const media = makeMedia(tmp, transport)
    const path = await media.getAvatarPath('s1', AVATAR_URL)
    expect(path).toBe(avatar)
    expect(transport.requests).toEqual([])
  })

  it('test_horizontal_cover_downloads_with_async_client', async () => {
    const tmp = newTempDir()
    const transport = fakeTransport()
    const media = makeMedia(tmp, transport)
    const path = await media.getHorizontalCoverPath('10', { appid: '10' })
    expect(existsSync(path!)).toBe(true)
    expect(transport.urls[0]!.endsWith('appids=10&l=schinese')).toBe(true)
    expect(transport.urls).toContain(HEADER_URL)
  })
})

describe('avatar cache rules (TS additions, not in test_avatar_download.py)', () => {
  it('refreshes an expired avatar and keeps the stale file when the download fails', async () => {
    const tmp = newTempDir()
    const avatar = join(tmp, 'avatars', 's1.jpg')
    mkdirSync(join(tmp, 'avatars'), { recursive: true })
    writeFileSync(avatar, Buffer.from('stale'))
    await ageFile(avatar, 2 * DAY_MS)
    // 过期后重新下载；下载失败时保留旧文件并返回它
    const failing = new FakeTransport().onRequest(() => ({ status: 500, body: Buffer.from('x') }))
    expect(await makeMedia(tmp, failing).getAvatarPath('s1', AVATAR_URL)).toBe(avatar)
    expect(readFileSync(avatar).toString()).toBe('stale')
    expect(failing.urls).toEqual([AVATAR_URL])
    const transport = new FakeTransport().onRequest(() => ({ body: Buffer.from('fresh') }))
    expect(await makeMedia(tmp, transport).getAvatarPath('s1', AVATAR_URL)).toBe(avatar)
    expect(readFileSync(avatar).toString()).toBe('fresh')
    // 新文件在 TTL 内直接复用
    expect(await makeMedia(tmp, transport).getAvatarPath('s1', AVATAR_URL)).toBe(avatar)
    expect(transport.urls).toEqual([AVATAR_URL])
  })

  it('treats an avatar TTL of 0 as never expiring, even with forceUpdate', async () => {
    const tmp = newTempDir()
    const avatar = join(tmp, 'avatars', 's1.jpg')
    mkdirSync(join(tmp, 'avatars'), { recursive: true })
    writeFileSync(avatar, Buffer.from('stale'))
    await ageFile(avatar, 2 * DAY_MS)
    const transport = new FakeTransport()
    const media = makeMedia(tmp, transport, { avatarTtlSeconds: 0 })
    expect(await media.getAvatarPath('s1', AVATAR_URL, { forceUpdate: true })).toBe(avatar)
    expect(transport.requests).toEqual([])
    // 没有地址：本地有就用本地，没有就 null（目录照常创建）
    expect(await media.getAvatarPath('s1', '')).toBe(avatar)
    expect(await media.getAvatarPath('s2', null)).toBeNull()
    expect(existsSync(join(tmp, 'avatars'))).toBe(true)
    expect(transport.requests).toEqual([])
  })

  it('forceUpdate re-downloads a fresh avatar; a failed download with no cached file yields null', async () => {
    const tmp = newTempDir()
    const avatar = join(tmp, 'avatars', 's1.jpg')
    mkdirSync(join(tmp, 'avatars'), { recursive: true })
    writeFileSync(avatar, Buffer.from('fresh'))
    const transport = new FakeTransport().onRequest(() => ({ body: Buffer.from('ok') }))
    const media = makeMedia(tmp, transport)
    expect(await media.getAvatarPath('s1', AVATAR_URL, { forceUpdate: true })).toBe(avatar)
    expect(transport.urls).toEqual([AVATAR_URL])
    expect(readFileSync(avatar).toString()).toBe('ok')
    // 没有地址时不发请求：本地有文件就返回它
    const empty = new FakeTransport()
    expect(await makeMedia(tmp, empty).getAvatarPath('s1', null, { forceUpdate: true })).toBe(avatar)
    expect(empty.requests).toEqual([])
    // 非 200 / 网络错误且本地无缓存 → null，不落文件
    const notFound = new FakeTransport().onRequest(() => ({ status: 404, body: Buffer.from('x') }))
    expect(await makeMedia(tmp, notFound).getAvatarPath('s404', AVATAR_URL)).toBeNull()
    const offline = new FakeTransport().onRequest(() => ({ error: new HttpError('network', 'ECONNRESET') }))
    expect(await makeMedia(tmp, offline).getAvatarPath('s500', AVATAR_URL)).toBeNull()
    expect(existsSync(join(tmp, 'avatars', 's404.jpg'))).toBe(false)
    expect(existsSync(join(tmp, 'avatars', 's500.jpg'))).toBe(false)
  })

  it('does not swallow cancellation', async () => {
    const tmp = newTempDir()
    const transport = new FakeTransport().onRequest(() => ({ body: Buffer.from('x'), delayMs: 60_000 }))
    const media = makeMedia(tmp, transport)
    // 头像：请求进行中被取消
    const controller = new AbortController()
    const pendingAvatar = media.getAvatarPath('s1', AVATAR_URL, { signal: controller.signal })
    controller.abort()
    expect(isAbortError(await pendingAvatar.catch((error: unknown) => error))).toBe(true)
    expect(existsSync(join(tmp, 'avatars', 's1.jpg'))).toBe(false)
    // 竖版封面：SGDB 请求进行中被取消（内部兜底 catch 不吞 AbortError）
    const sgdbController = new AbortController()
    const pendingCover = media.getCoverPath('1', 'Game', { sgdbApiKey: 'k', signal: sgdbController.signal })
    sgdbController.abort()
    expect(isAbortError(await pendingCover.catch((error: unknown) => error))).toBe(true)
    // 两次调用各记录到一次被取消的请求，且都没有落文件
    expect(transport.requests).toHaveLength(2)
    expect(existsSync(join(tmp, 'covers_v', '1.jpg'))).toBe(false)
  })
})

describe('avatar frame url (TS additions, not in test_avatar_download.py)', () => {
  const SID = '76561198000000000'
  const PROFILE_URL = `https://steamcommunity.com/profiles/${SID}/?l=english`
  const FRAME_URL = 'https://cdn.example/frame.png'
  const SRCSET_HTML =
    '<div class="profile_avatar_frame">' +
    '<img class="profile_avatar_frame" src="https://cdn.example/frame_64.png" ' +
    'srcset="https://cdn.example/frame_64.png 1x, https://cdn.example/frame.png 2x">' +
    '</div>'
  // 页面里的写法是 "\/"；这里用 JS 字符串字面量表示同一段文本
  const PROFILE_DATA_HTML =
    '<div class="profile_avatar_frame"></div>' +
    '<script>\njQuery( function() {\n\tg_rgProfileData = {"steamid":"' + SID +
    '","avatar_frame":{"url":"https:\\/\\/cdn.example\\/frame_json.png"}};\n});\n</script>'
  const NO_FRAME_HTML = '<div class="playerAvatar"></div>'

  it('parses the srcset of profile_avatar_frame (last candidate) and caches the url in memory', async () => {
    const tmp = newTempDir()
    const transport = new FakeTransport().onRequest(() => ({ body: SRCSET_HTML }))
    const media = makeMedia(tmp, transport)
    expect(await media.getAvatarFrameUrl(SID)).toBe(FRAME_URL)
    expect(await media.getAvatarFrameUrl(SID)).toBe(FRAME_URL)
    expect(transport.requests).toHaveLength(1)
    expect(transport.requests[0]).toMatchObject({ url: PROFILE_URL, followRedirects: true, responseType: 'text' })
    // 只有一个地址、没有描述符的 srcset：结果与原实现相同
    const single = new FakeTransport().onRequest(() => ({
      body: '<div class="profile_avatar_frame"><img srcset="https://cdn.example/only.png"></div>',
    }))
    expect(await makeMedia(tmp, single).getAvatarFrameUrl('1')).toBe('https://cdn.example/only.png')
  })

  it('falls back to g_rgProfileData.avatar_frame.url, and srcset wins when both are present', async () => {
    const tmp = newTempDir()
    const jsonOnly = new FakeTransport().onRequest(() => ({ body: PROFILE_DATA_HTML }))
    expect(await makeMedia(tmp, jsonOnly).getAvatarFrameUrl(SID)).toBe('https://cdn.example/frame_json.png')
    expect(jsonOnly.requests).toHaveLength(1)
    const both = new FakeTransport().onRequest(() => ({ body: SRCSET_HTML + PROFILE_DATA_HTML }))
    expect(await makeMedia(tmp, both).getAvatarFrameUrl('2')).toBe(FRAME_URL)
    // avatar_frame 不是对象 / 没有 url / JSON 解析失败 → 视为没有头像框
    const broken = new FakeTransport().onRequest(() => ({ body: '<script>g_rgProfileData = {"avatar_frame":{"name":"x"}};</script>' }))
    expect(await makeMedia(tmp, broken).getAvatarFrameUrl('3')).toBeNull()
    const malformed = new FakeTransport().onRequest(() => ({ body: '<script>g_rgProfileData = {not json};</script>' }))
    expect(await makeMedia(tmp, malformed).getAvatarFrameUrl('4')).toBeNull()
  })

  it('caches a missing frame as null and re-scrapes once the TTL has passed', async () => {
    const tmp = newTempDir()
    let now = 1000
    const clock = createClock(() => now)
    const transport = new FakeTransport().onRequest(() => ({ body: NO_FRAME_HTML }))
    const media = makeMedia(tmp, transport, { clock, avatarFrameTtlSeconds: 100 })
    expect(await media.getAvatarFrameUrl(SID)).toBeNull()
    now += 50
    expect(await media.getAvatarFrameUrl(SID)).toBeNull()
    expect(transport.requests).toHaveLength(1)
    // 距记录时刻 110 秒 ≥ 100 秒：重新抓取
    now += 60
    expect(await media.getAvatarFrameUrl(SID)).toBeNull()
    expect(transport.requests).toHaveLength(2)
    // TTL 为 0：永不过期
    const never = new FakeTransport().onRequest(() => ({ body: NO_FRAME_HTML }))
    const sticky = makeMedia(tmp, never, { clock: createClock(() => now), avatarFrameTtlSeconds: 0 })
    await sticky.getAvatarFrameUrl(SID)
    now += 10 * 365 * 24 * 3600
    await sticky.getAvatarFrameUrl(SID)
    expect(never.requests).toHaveLength(1)
  })

  it('does not cache when the profile request fails or the status is not 200', async () => {
    const tmp = newTempDir()
    const warn = vi.fn()
    const logger: Logger = { ...silentLogger, warn }
    const transport = new FakeTransport().onRequest((request) =>
      request.url.includes('/999/')
        ? { status: 302, body: Buffer.from('redirect') }
        : { error: new HttpError('timeout', '请求超时') },
    )
    const media = makeMedia(tmp, transport, { logger })
    // 非 200：不缓存，每次都重新请求，也不算异常
    expect(await media.getAvatarFrameUrl('999')).toBeNull()
    expect(await media.getAvatarFrameUrl('999')).toBeNull()
    expect(transport.requests).toHaveLength(2)
    expect(warn).not.toHaveBeenCalled()
    // 请求异常：null + 一条 warning，同样不缓存
    expect(await media.getAvatarFrameUrl('111')).toBeNull()
    expect(await media.getAvatarFrameUrl('111')).toBeNull()
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn.mock.calls[0]![0]).toBe('[get_avatar_frame_url] 异常: HttpError: 请求超时')
    expect(transport.requests).toHaveLength(4)
  })

  it('resolveAvatarFrame does the two-step lookup every renderer repeats (local cache → url → download)', async () => {
    const tmp = newTempDir()
    const transport = new FakeTransport().onRequest((request) => {
      if (request.url === PROFILE_URL) return { body: SRCSET_HTML }
      return { body: Buffer.from('frame') }
    })
    const media = makeMedia(tmp, transport)
    const path = await media.resolveAvatarFrame(SID)
    expect(path).toBe(join(tmp, 'avatar_frames', `${SID}_09e93095908f.png`))
    expect(readFileSync(path!)).toEqual(Buffer.from('frame'))
    expect(transport.urls).toEqual([PROFILE_URL, FRAME_URL])
    // 第二次：本地已有新鲜缓存，不再发请求
    expect(await media.resolveAvatarFrame(SID)).toBe(path)
    expect(transport.requests).toHaveLength(2)
    // 没有头像框的玩家：null，且地址的负结果被缓存
    const none = new FakeTransport().onRequest(() => ({ body: NO_FRAME_HTML }))
    const empty = makeMedia(tmp, none)
    expect(await empty.resolveAvatarFrame('222')).toBeNull()
    expect(await empty.resolveAvatarFrame('222')).toBeNull()
    expect(none.requests).toHaveLength(1)
  })
})

describe('avatar frame path (TS additions, not in test_avatar_download.py)', () => {
  it('returns a cached frame by steamid prefix without any request', async () => {
    const tmp = newTempDir()
    const frameDir = join(tmp, 'avatar_frames')
    mkdirSync(frameDir, { recursive: true })
    const cached = join(frameDir, '7656119_abc123.png')
    writeFileSync(cached, Buffer.from('frame'))
    // 另一个 steamid 的文件、以及不是 png 的文件都不匹配
    writeFileSync(join(frameDir, '765611980_def456.png'), Buffer.from('other'))
    writeFileSync(join(frameDir, '7656119_notpng.jpg'), Buffer.from('x'))
    const transport = new FakeTransport()
    const media = makeMedia(tmp, transport)
    expect(await media.getAvatarFramePath('7656119')).toBe(cached)
    // 本地有新鲜缓存时即使给了地址也不下载
    expect(await media.getAvatarFramePath('7656119', 'https://cdn.example/ignored.png')).toBe(cached)
    expect(await media.getAvatarFramePath('765611980')).toBe(join(frameDir, '765611980_def456.png'))
    expect(await media.getAvatarFramePath('76561198')).toBeNull()
    expect(transport.requests).toEqual([])
    // TTL 为 0：再旧的缓存也直接用
    await ageFile(cached, 2 * DAY_MS)
    expect(await makeMedia(tmp, transport, { avatarFrameTtlSeconds: 0 }).getAvatarFramePath('7656119')).toBe(cached)
    expect(transport.requests).toEqual([])
    // 缓存过期且没有地址：原实现在这种情况下返回 None（不会退回旧文件）
    expect(await makeMedia(tmp, transport, { avatarFrameTtlSeconds: 100 }).getAvatarFramePath('7656119')).toBeNull()
  })

  it('downloads the frame to <steamid>_<md5[:12]>.png and reuses it within the TTL', async () => {
    const tmp = newTempDir()
    const frameUrl = 'https://cdn.example/frame.png'
    const transport = new FakeTransport().onRequest((request) =>
      request.url === frameUrl ? { body: Buffer.from('ok') } : { status: 404, body: Buffer.alloc(0) },
    )
    const media = makeMedia(tmp, transport)
    const path = await media.getAvatarFramePath('7656119', frameUrl)
    // hashlib.md5(url.encode()).hexdigest()[:12] == 09e93095908f（对照真实 Python 的输出）
    expect(createHash('md5').update(frameUrl, 'utf8').digest('hex').slice(0, 12)).toBe('09e93095908f')
    expect(path).toBe(join(tmp, 'avatar_frames', '7656119_09e93095908f.png'))
    expect(readFileSync(path!)).toEqual(Buffer.from('ok'))
    expect(transport.requests).toHaveLength(1)
    expect(transport.requests[0]!.url).toBe(frameUrl)
    // 头像框图片的请求不跟随重定向（httpx 默认行为）
    expect(transport.requests[0]!.followRedirects).toBeUndefined()
    // 再取：命中本地扫描（先扫本地，再看地址），不再请求
    expect(await media.getAvatarFramePath('7656119', frameUrl)).toBe(path)
    expect(await media.getAvatarFramePath('7656119', 'https://cdn.example/other.png')).toBe(path)
    expect(transport.requests).toHaveLength(1)
    // 另一位玩家：新地址下载失败且本地没有 → null
    expect(await media.getAvatarFramePath('765611981', 'https://cdn.example/other.png')).toBeNull()
    expect(transport.requests).toHaveLength(2)
    // 缓存过期后下载失败：退回同地址的旧文件
    await ageFile(path!, 2 * DAY_MS)
    const failing = new FakeTransport().onRequest(() => ({ status: 500, body: Buffer.alloc(0) }))
    expect(await makeMedia(tmp, failing, { avatarFrameTtlSeconds: 100 }).getAvatarFramePath('7656119', frameUrl)).toBe(path)
    expect(failing.urls).toEqual([frameUrl])
  })
})

describe('horizontal cover (TS additions, not in test_avatar_download.py)', () => {
  const detailsUrl = (appid: string | number, base = 'https://store.steampowered.com'): string =>
    `${base}/api/appdetails?appids=${appid}&l=schinese`

  it('uses the local file if it exists, even without an appid', async () => {
    const tmp = newTempDir()
    mkdirSync(join(tmp, 'covers_h'))
    writeFileSync(join(tmp, 'covers_h', '10.jpg'), Buffer.from('cached'))
    const transport = new FakeTransport()
    const media = makeMedia(tmp, transport)
    expect(await media.getHorizontalCoverPath('10')).toBe(join(tmp, 'covers_h', '10.jpg'))
    expect(await media.getHorizontalCoverPath('99', { appid: '' })).toBeNull()
    expect(await media.getHorizontalCoverPath('98', { appid: 0 })).toBeNull()
    expect(existsSync(join(tmp, 'covers_h', '99.jpg'))).toBe(false)
    expect(transport.requests).toEqual([])
  })

  it('returns null when the store api or the image fails, without creating a file', async () => {
    const tmp = newTempDir()
    const warn = vi.fn()
    const logger: Logger = { ...silentLogger, warn }
    const transport = new FakeTransport().onRequest((request) => {
      if (request.url === detailsUrl(501)) return { status: 500, body: Buffer.from('boom') }
      if (request.url === detailsUrl(502)) return { body: { 502: { success: false } } }
      if (request.url === detailsUrl(503)) return { body: { 503: { data: { header_image: 'https://cdn.example/missing.png' } } } }
      if (request.url === detailsUrl(504)) return { body: 'not json' }
      if (request.url === detailsUrl(505)) return { error: new HttpError('timeout', '请求超时') }
      return { status: 500, body: Buffer.alloc(0) }
    })
    const media = makeMedia(tmp, transport, { logger })
    for (const appid of ['501', '502', '503', '504', '505']) {
      expect(await media.getHorizontalCoverPath(appid, { appid }), appid).toBeNull()
      expect(existsSync(join(tmp, 'covers_h', `${appid}.jpg`)), appid).toBe(false)
    }
    // 非 200 与缺字段：只发一次请求；图片失败：两次；JSON 解析失败 / 超时：一次
    expect(transport.urls.filter((url) => url.includes('appdetails'))).toHaveLength(5)
    expect(transport.urls.filter((url) => url.includes('missing.png'))).toHaveLength(1)
    // 非 200 的响应体（这里是 "boom"）不被解析，所以不算异常：只有 JSON 解析失败与超时各报一次
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn.mock.calls[0]![0]).toMatch(/^\[get_horizontal_cover_path\] 获取横版封面异常: .*not json/)
  })

  it('honours the steam_store_base override and keeps the schinese appdetails request', async () => {
    const tmp = newTempDir()
    const transport = new FakeTransport().onRequest((request) =>
      request.url.includes('appdetails') ? { body: { 10: { data: { header_image: HEADER_URL } } } } : { body: Buffer.from('jpg') },
    )
    const media = makeMedia(tmp, transport, { steamStoreBase: 'https://store.example///' })
    expect(await media.getHorizontalCoverPath('10', { appid: 10 })).toBe(join(tmp, 'covers_h', '10.jpg'))
    expect(transport.urls).toEqual([detailsUrl(10, 'https://store.example'), HEADER_URL])
    // 先取文本、看过状态码再解析 JSON；不跟随重定向
    expect(transport.requests[0]!.responseType).toBe('text')
    expect(transport.requests[0]!.followRedirects).toBeUndefined()
    expect(readFileSync(join(tmp, 'covers_h', '10.jpg')).toString()).toBe('jpg')
    // 单次调用的覆盖优先于构造时的地址
    await media.getHorizontalCoverPath('11', { appid: 11, steamStoreBase: 'https://mirror.example' })
    expect(transport.urls[2]).toBe(detailsUrl(11, 'https://mirror.example'))
  })
})

describe('vertical cover (TS additions, not in test_avatar_download.py)', () => {
  const SGDB = 'https://www.steamgriddb.com'
  const GRID_QUERY = '?dimensions=600x900&type=static&limit=1'
  const AUTH = { Authorization: 'Bearer sgdb-key' }
  const SGDB_SEARCH = { success: true, data: [{ id: 1234, name: 'Hollow Knight' }] }
  const SGDB_GRIDS = {
    success: true,
    data: [
      { id: 1, type: 'animated', url: 'https://cdn.example/grid_animated.mp4' },
      { id: 2, type: 'static', url: 'https://cdn.example/grid_static.png' },
      { id: 3, type: 'static', url: 'https://cdn.example/grid_static_2.png' },
    ],
  }
  const NEKOPARA_COVER = 'https://cdn.example/nekopara.png'
  // 按 appid 查 SteamGridDB 游戏名、再按名字搜封面的兜底链路（两段重复代码共用的一组响应）
  const fallbackResponses = (url: string): ScriptedResponse | undefined => {
    if (url === `${SGDB}/api/v2/games/steam/385800`) return { body: { success: true, data: { id: 55, name: 'NEKOPARA Vol. 0' } } }
    // 兜底里的搜索名原实现没有做 URL 编码
    if (url === `${SGDB}/api/v2/search/autocomplete/NEKOPARA Vol. 0`) return { body: { success: true, data: [{ id: 66 }] } }
    if (url === `${SGDB}/api/v2/grids/game/66${GRID_QUERY}`) return { body: { success: true, data: [{ id: 9, url: NEKOPARA_COVER }] } }
    return undefined
  }
  const sgdbHandler: ScriptedHandler = (request) => {
    if (request.url === `${SGDB}/api/v2/search/autocomplete/Hollow%20Knight`) return { body: SGDB_SEARCH }
    if (request.url === `${SGDB}/api/v2/grids/game/1234${GRID_QUERY}`) return { body: SGDB_GRIDS }
    if (request.url === 'https://cdn.example/grid_static.png') return { body: Buffer.from('png') }
    return { status: 404, body: Buffer.alloc(0) }
  }

  it('falls back to the bundled missingcover.jpg when nothing is configured', async () => {
    const tmp = newTempDir()
    const transport = new FakeTransport()
    const media = makeMedia(tmp, transport)
    expect(await media.getSgdbVerticalCover('Hollow Knight', {})).toBeNull()
    expect(await media.getSgdbVerticalCover('Hollow Knight', { sgdbApiKey: '' })).toBeNull()
    expect(await media.getCoverPath('123', 'Hollow Knight', {})).toBe(MISSING_COVER)
    expect(await media.getCoverPath('123', 'Hollow Knight', { appid: 123 })).toBe(MISSING_COVER)
    expect(await media.getCoverPath('123', '', {})).toBe(MISSING_COVER)
    expect(transport.requests).toEqual([])
  })

  it('prefers the Steam library_capsule_2x when a Steam key is given', async () => {
    const tmp = newTempDir()
    const capsule = `${STEAM_STORE_ASSET_BASE}/440/library_600x900_2x.jpg`
    const transport = new FakeTransport().onRequest((request) => {
      if (request.url.includes('IStoreBrowseService')) {
        return {
          body: {
            response: {
              store_items: [
                { appid: 12345, assets: { library_capsule_2x: 'other.jpg' } },
                { appid: 440, assets: { library_capsule_2x: 'library_600x900_2x.jpg' } },
              ],
            },
          },
        }
      }
      return request.url === capsule ? { body: Buffer.from('capsule') } : { status: 404, body: Buffer.alloc(0) }
    })
    const media = makeMedia(tmp, transport)
    const path = await media.getCoverPath('440', 'Team Fortress 2', {
      appid: 440,
      steamApiKey: 'steam-key',
      sgdbApiKey: 'sgdb-key',
    })
    expect(path).toBe(join(tmp, 'covers_v', '440_library_capsule_2x.jpg'))
    expect(readFileSync(path!).toString()).toBe('capsule')
    // 先问 Steam 接口，再下载 CDN 图片；没有走到 SteamGridDB
    expect(transport.urls).toHaveLength(2)
    expect(transport.urls[0]!.startsWith('https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?key=steam-key&input_json=')).toBe(
      true,
    )
    expect(transport.urls[1]).toBe(capsule)
    // 本地已有 Steam 封面：直接复用，不再请求
    expect(await media.getCoverPath('440', 'Team Fortress 2', { appid: 440, steamApiKey: 'steam-key' })).toBe(path)
    expect(transport.requests).toHaveLength(2)
  })

  it('falls through to SteamGridDB when the Steam cover is unavailable', async () => {
    const tmp = newTempDir()
    const transport = new FakeTransport().onRequest((request) => {
      if (request.url.includes('IStoreBrowseService')) return { status: 500, body: Buffer.alloc(0) }
      return sgdbHandler(request)
    })
    const media = makeMedia(tmp, transport)
    expect(await media.getCoverPath('hk', 'Hollow Knight', { steamApiKey: 'steam-key', sgdbApiKey: 'sgdb-key' })).toBe(
      join(tmp, 'covers_v', 'hk.jpg'),
    )
    expect(existsSync(join(tmp, 'covers_v', 'hk_library_capsule_2x.jpg'))).toBe(false)
  })

  it('uses SteamGridDB and prefers a static grid among the first three', async () => {
    const tmp = newTempDir()
    const transport = new FakeTransport().onRequest(sgdbHandler)
    const media = makeMedia(tmp, transport)
    const path = await media.getCoverPath('hk', 'Hollow Knight', { sgdbApiKey: 'sgdb-key' })
    expect(path).toBe(join(tmp, 'covers_v', 'hk.jpg'))
    expect(readFileSync(path!)).toEqual(Buffer.from('png'))
    expect(transport.urls).toEqual([
      `${SGDB}/api/v2/search/autocomplete/Hollow%20Knight`,
      `${SGDB}/api/v2/grids/game/1234${GRID_QUERY}`,
      'https://cdn.example/grid_static.png',
    ])
    expect(transport.requests.map((request) => request.headers)).toEqual([AUTH, AUTH, undefined])
    expect(transport.requests[0]!.responseType).toBe('json')
    expect(transport.requests[0]!.followRedirects).toBeUndefined()
    // 指定搜索名时用它搜索；前 3 个里没有静态封面时取第一个
    const animated = new FakeTransport().onRequest((request) => {
      if (request.url === `${SGDB}/api/v2/search/autocomplete/Link%27s%20Awakening`) return { body: SGDB_SEARCH }
      if (request.url === `${SGDB}/api/v2/grids/game/1234${GRID_QUERY}`) {
        return {
          body: {
            success: true,
            data: [
              { type: 'animated', url: 'https://cdn.example/a1.png' },
              { type: 'animated', url: 'https://cdn.example/a2.png' },
              { type: 'animated', url: 'https://cdn.example/a3.png' },
              { type: 'static', url: 'https://cdn.example/s4.png' },
            ],
          },
        }
      }
      return { body: Buffer.from('png') }
    })
    expect(
      await makeMedia(tmp, animated).getSgdbVerticalCover('Zelda', { sgdbApiKey: 'k', sgdbGameName: "Link's Awakening" }),
    ).toBe('https://cdn.example/a1.png')
    expect(animated.urls[0]).toBe(`${SGDB}/api/v2/search/autocomplete/Link%27s%20Awakening`)
  })

  it('falls back to the SGDB game-name lookup by appid when the name search finds nothing', async () => {
    const tmp = newTempDir()
    const transport = new FakeTransport().onRequest(
      (request) =>
        fallbackResponses(request.url) ??
        (request.url === `${SGDB}/api/v2/search/autocomplete/Some%20Alias`
          ? { body: { success: true, data: [] } }
          : { body: { success: false } }),
    )
    const media = makeMedia(tmp, transport)
    expect(await media.getSgdbVerticalCover('Some Alias', { sgdbApiKey: 'sgdb-key', appid: 385800 })).toBe(NEKOPARA_COVER)
    expect(transport.urls).toEqual([
      `${SGDB}/api/v2/search/autocomplete/Some%20Alias`,
      `${SGDB}/api/v2/games/steam/385800`,
      `${SGDB}/api/v2/search/autocomplete/NEKOPARA Vol. 0`,
      `${SGDB}/api/v2/grids/game/66${GRID_QUERY}`,
    ])
    // 没有 appid 可兜底 → 只有搜索这一个请求；按 appid 查不到游戏名 → 两个请求
    expect(await media.getSgdbVerticalCover('Unknown', { sgdbApiKey: 'sgdb-key' })).toBeNull()
    expect(transport.urls.slice(-1)).toEqual([`${SGDB}/api/v2/search/autocomplete/Unknown`])
    expect(await media.getSgdbVerticalCover('Unknown', { sgdbApiKey: 'sgdb-key', appid: 1 })).toBeNull()
    expect(transport.urls.slice(-2)).toEqual([
      `${SGDB}/api/v2/search/autocomplete/Unknown`,
      `${SGDB}/api/v2/games/steam/1`,
    ])
    // 搜到了游戏但没有封面：同样兜底
    const noGrids = new FakeTransport().onRequest((request) => {
      if (request.url === `${SGDB}/api/v2/search/autocomplete/Another%20Alias`) return { body: SGDB_SEARCH }
      if (request.url === `${SGDB}/api/v2/grids/game/1234${GRID_QUERY}`) return { body: { success: true, data: [] } }
      return fallbackResponses(request.url) ?? { body: { success: false } }
    })
    expect(await makeMedia(tmp, noGrids).getSgdbVerticalCover('Another Alias', { sgdbApiKey: 'sgdb-key', appid: '385800' })).toBe(
      NEKOPARA_COVER,
    )
    expect(noGrids.urls).toEqual([
      `${SGDB}/api/v2/search/autocomplete/Another%20Alias`,
      `${SGDB}/api/v2/grids/game/1234${GRID_QUERY}`,
      `${SGDB}/api/v2/games/steam/385800`,
      `${SGDB}/api/v2/search/autocomplete/NEKOPARA Vol. 0`,
      `${SGDB}/api/v2/grids/game/66${GRID_QUERY}`,
    ])
    // 游戏信息接口返回的不是预期形状：不发后续请求
    const odd = new FakeTransport().onRequest((request) => {
      if (request.url === `${SGDB}/api/v2/games/steam/385800`) return { body: { success: true, data: [] } }
      return { body: { success: false } }
    })
    expect(await makeMedia(tmp, odd).getSgdbVerticalCover('Unknown', { sgdbApiKey: 'k', appid: 385800 })).toBeNull()
    expect(odd.urls).toHaveLength(2)
  })

  it('honours the sgdb_api_base override', async () => {
    const tmp = newTempDir()
    const transport = new FakeTransport().onRequest((request) => {
      const path = new URL(request.url).pathname
      if (path.endsWith('/search/autocomplete/Game')) return { body: SGDB_SEARCH }
      if (path.endsWith('/grids/game/1234')) return { body: { success: true, data: [] } }
      if (path.endsWith('/games/steam/1')) return { body: { success: false } }
      return { status: 404, body: Buffer.alloc(0) }
    })
    const media = makeMedia(tmp, transport, { sgdbApiBase: 'https://sgdb.example///' })
    await media.getSgdbVerticalCover('Game', { sgdbApiKey: 'k', appid: 1 })
    expect(transport.urls).toEqual([
      'https://sgdb.example/api/v2/search/autocomplete/Game',
      'https://sgdb.example/api/v2/grids/game/1234?dimensions=600x900&type=static&limit=1',
      'https://sgdb.example/api/v2/games/steam/1',
    ])
    // 单次调用的覆盖优先于构造时的地址
    await media.getSgdbVerticalCover('Game', { sgdbApiKey: 'k', sgdbApiBase: 'https://mirror.example' })
    expect(transport.urls.at(-1)).toBe('https://mirror.example/api/v2/grids/game/1234?dimensions=600x900&type=static&limit=1')
  })

  it('reuses a cached cover without any request; forceUpdate or an expired TTL fetches again', async () => {
    const tmp = newTempDir()
    mkdirSync(join(tmp, 'covers_v'), { recursive: true })
    const cached = join(tmp, 'covers_v', '123.jpg')
    writeFileSync(cached, Buffer.from('cached'))
    const transport = new FakeTransport().onRequest(() => ({ body: { success: false } }))
    const media = makeMedia(tmp, transport)
    // TTL 0（默认）：本地存在即有效
    expect(await media.getCoverPath('123', 'Game', { sgdbApiKey: 'k' })).toBe(cached)
    // forceUpdate：重新获取。没有给 appid 时用 gameid（"123"）兜底查 SteamGridDB 游戏名，也查不到 → 内置封面
    expect(await media.getCoverPath('123', 'Game', { sgdbApiKey: 'k', forceUpdate: true })).toBe(MISSING_COVER)
    expect(transport.urls).toEqual([`${SGDB}/api/v2/search/autocomplete/Game`, `${SGDB}/api/v2/games/steam/123`])
    expect(readFileSync(cached).toString()).toBe('cached')
    // 配了 TTL：过期后重新获取
    await ageFile(cached, 2 * DAY_MS)
    const expiring = makeMedia(tmp, transport, { coverVerticalTtlSeconds: 3600 })
    expect(await expiring.getCoverPath('123', 'Game', { sgdbApiKey: 'k' })).toBe(MISSING_COVER)
    expect(transport.requests).toHaveLength(4)
  })

  it('swallows SGDB transport failures and malformed responses, returning null', async () => {
    const tmp = newTempDir()
    const warn = vi.fn()
    const logger: Logger = { ...silentLogger, warn }
    const transport = new FakeTransport().onRequest((request) => {
      if (request.url.includes('/autocomplete/')) return { body: { success: true, data: 5 } }
      return { error: new HttpError('network', 'ECONNREFUSED') }
    })
    const media = makeMedia(tmp, transport, { logger })
    // 搜索“有结果”但 data 不是列表：原实现在 data["data"][0] 处抛 TypeError，被兜底 catch 接住 → null
    expect(await media.getSgdbVerticalCover('Game', { sgdbApiKey: 'k' })).toBeNull()
    expect(transport.requests).toHaveLength(1)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toMatch(/^\[get_sgdb_vertical_cover\] SGDB API异常: TypeError: /)
    const offline = new FakeTransport().onRequest(() => ({ error: new HttpError('network', 'ECONNREFUSED') }))
    expect(await makeMedia(tmp, offline, { logger }).getSgdbVerticalCover('Game', { sgdbApiKey: 'k' })).toBeNull()
    expect(warn.mock.calls[1]![0]).toBe('[get_sgdb_vertical_cover] SGDB API异常: HttpError: ECONNREFUSED')
    // SteamGridDB 给了地址但图片下载失败：回退到内置封面
    const brokenImage = new FakeTransport().onRequest((request) => {
      if (request.url.includes('/search/')) return { body: SGDB_SEARCH }
      if (request.url.includes('/grids/')) {
        return { body: { success: true, data: [{ type: 'static', url: 'https://cdn.example/x.png' }] } }
      }
      return { status: 500, body: Buffer.alloc(0) }
    })
    expect(await makeMedia(tmp, brokenImage, { logger }).getCoverPath('9', 'Game', { sgdbApiKey: 'k' })).toBe(MISSING_COVER)
    expect(existsSync(join(tmp, 'covers_v', '9.jpg'))).toBe(false)
  })

  it('getSteamLibraryCoverUrl builds the request query like httpx and the CDN url like quote(safe="/")', async () => {
    const tmp = newTempDir()
    const assetPath = "Tom Clancy's Rainbow Six (2007)!*~ /é中"
    const transport = new FakeTransport().onRequest((request) => {
      if (request.url.includes('key=K1')) {
        return { body: { response: { store_items: [{ id: 10, assets: { library_capsule_2x: assetPath } }] } } }
      }
      return { body: { response: { store_items: [{ appid: 11, assets: {} }] } } }
    })
    const media = makeMedia(tmp, transport)
    expect(await media.getSteamLibraryCoverUrl(10, 'K1')).toBe(
      `${STEAM_STORE_ASSET_BASE}/10/Tom%20Clancy%27s%20Rainbow%20Six%20%282007%29%21%2A~%20/%C3%A9%E4%B8%AD`,
    )
    // httpx 的 params=dict → urlencode(key, input_json)；input_json 是紧凑分隔、保留非 ASCII 字符的 JSON
    expect(transport.urls).toEqual([
      'https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?key=K1&input_json=' +
        '%7B%22ids%22%3A%5B%7B%22appid%22%3A%2210%22%7D%5D%2C%22context%22%3A%7B%22language%22%3A%22schinese%22%2C%22country_code%22%3A%22CN%22%7D%2C%22data_request%22%3A%7B%22include_assets%22%3Atrue%7D%7D',
    ])
    expect(transport.requests[0]!.responseType).toBe('text')
    expect(transport.requests[0]!.followRedirects).toBeUndefined()
    // 没有 appid / Key：null 且不发请求
    expect(await media.getSteamLibraryCoverUrl(null, 'K1')).toBeNull()
    expect(await media.getSteamLibraryCoverUrl(10, null)).toBeNull()
    expect(await media.getSteamLibraryCoverUrl('', 'K1')).toBeNull()
    expect(await media.getSteamLibraryCoverUrl(10, '')).toBeNull()
    expect(transport.requests).toHaveLength(1)
    // 没有 library_capsule_2x 字段：null（按 appid 没匹配上时退回按 id 匹配）
    expect(await media.getSteamLibraryCoverUrl(11, 'K2')).toBeNull()
    expect(transport.requests).toHaveLength(2)
    // steam_api_base 覆盖；接口非 200：null
    const proxied = new FakeTransport().onRequest(() => ({ status: 500, body: Buffer.alloc(0) }))
    expect(await makeMedia(tmp, proxied, { steamApiBase: 'https://steam-api.example/' }).getSteamLibraryCoverUrl(10, 'K1')).toBeNull()
    expect(proxied.urls[0]!.startsWith('https://steam-api.example/IStoreBrowseService/GetItems/v1/?key=K1&input_json=')).toBe(true)
    // 接口异常：null，日志里带异常类型名
    const warn = vi.fn()
    const broken = new FakeTransport().onRequest(() => ({ error: new HttpError('timeout', '请求超时') }))
    expect(await makeMedia(tmp, broken, { logger: { ...silentLogger, warn } }).getSteamLibraryCoverUrl(10, 'K1')).toBeNull()
    expect(warn).toHaveBeenCalledWith('[get_steam_library_cover_url] Steam 接口异常: appid=10, 异常类型=HttpError')
  })
})

describe('pyQuote (TS additions, not in test_avatar_download.py)', () => {
  it('matches urllib.parse.quote with the default safe="/" (checked against real Python output)', () => {
    expect(pyQuote("Tom Clancy's Rainbow Six (2007)!*~ /é中")).toBe(
      "Tom%20Clancy%27s%20Rainbow%20Six%20%282007%29%21%2A~%20/%C3%A9%E4%B8%AD",
    )
    // encodeURIComponent 与 quote 的差异：! * ' ( ) 要编码，/ 不编码
    expect(pyQuote('a/b!c*d')).toBe('a/b%21c%2Ad')
    expect(pyQuote('Half-Life: Alyx')).toBe('Half-Life%3A%20Alyx')
    expect(pyQuote('NEKOPARA Vol. 0')).toBe('NEKOPARA%20Vol.%200')
  })
})
