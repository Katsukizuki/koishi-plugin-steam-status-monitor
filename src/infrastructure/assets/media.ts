/**
 * 媒体缓存：头像、头像框、竖版 / 横版封面的本地缓存与下载。
 *
 * 对应原插件 src/presentation/renderers/game_start.py 里的
 * get_avatar_path / get_avatar_frame_url / get_avatar_frame_path / get_sgdb_vertical_cover / get_cover_path /
 * get_horizontal_cover_path，以及 src/presentation/renderers/steam_cover.py 的 get_steam_library_cover_url。
 * game_end.py 里另有一份几乎相同的 get_sgdb_vertical_cover / get_cover_path（少了“优先静态封面”与主查兜底、
 * 搜索名不做 URL 编码），以 game_start.py 的版本为准，这里只保留一份。
 *
 * 缓存规则与原实现一致：
 * - 头像：<数据目录>/avatars/<steamid>.jpg，TTL 默认 86400 秒，0 = 永不过期；
 * - 头像框：<数据目录>/avatar_frames/<steamid>_<地址 md5 前 12 位>.png，TTL 默认 604800 秒；
 *   头像框地址另有一份内存缓存，按同一个 TTL 刷新；
 * - 竖版封面：先 Steam library_capsule_2x（<gameid>_library_capsule_2x.jpg），再 SteamGridDB（<gameid>.jpg），
 *   都没有就用内置的 missingcover.jpg；TTL 默认 0 = 本地存在即视为有效；
 * - 横版封面：<数据目录>/covers_h/<gameid>.jpg，本地存在就直接用（原实现不看过期时间）。
 *
 * 与原实现的差别：
 * - TTL 原先放在模块级 _cache_config 里，而 set_cache_config() 在整个插件中从未被调用，
 *   配置项 cache_*_hours 实际不生效；这里改为构造参数（秒），默认值就是原实现实际在用的值。
 * - 网络、时间、日志全部经由注入的 HttpTransport / Clock / Logger。原实现各处自建 httpx.AsyncClient，
 *   其中封面相关的几处只传了 proxy、漏了自定义 CA；现在统一走同一个 transport，代理与 CA 一致生效。
 * - 诊断输出原先是裸 print，这里改走 logger（常规过程 debug，异常 warning）。
 * - 头像框的 srcset：原实现取到的是整个属性值（“地址 1x, 地址 2x”），拿去下载必然失败；
 *   这里按 srcset 语法取最后一个候选的地址（分辨率最高的那张）。
 *
 * 方法名与原 Python 函数一一对应：get_avatar_path → getAvatarPath，以此类推。
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isAbortError } from '../../application/ports/clock.js'
import type { Clock } from '../../application/ports/clock.js'
import { pyStr, pyTruthy } from '../../domain/pyCompat.js'
import type { HttpTransport } from '../http/client.js'
import { formatError, silentLogger } from '../logging/logger.js'
import type { Logger } from '../logging/logger.js'
import { IMAGES_DIR } from './paths.js'

/** 各处 httpx.AsyncClient(timeout=10) 的整体超时。 */
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
/** _cache_config 的默认值。 */
const DEFAULT_AVATAR_TTL_SECONDS = 86400
const DEFAULT_AVATAR_FRAME_TTL_SECONDS = 604800
const DEFAULT_COVER_VERTICAL_TTL_SECONDS = 0

/** Steam Web API 官方根地址（steam_api_base 留空时使用）。 */
export const DEFAULT_STEAM_API_BASE = 'https://api.steampowered.com'
/** Steam 商店官方根地址（steam_store_base 留空时使用）。 */
export const DEFAULT_STEAM_STORE_BASE = 'https://store.steampowered.com'
/** SteamGridDB 官方根地址（sgdb_api_base 留空时使用）。 */
export const DEFAULT_SGDB_API_BASE = 'https://www.steamgriddb.com'
/** Steam 商店素材 CDN（对应 STEAM_STORE_ASSET_BASE）。 */
export const STEAM_STORE_ASSET_BASE = 'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps'
/** SteamGridDB 竖版封面的筛选条件：600x900、静态、取 1 张。 */
const SGDB_GRID_QUERY = '?dimensions=600x900&type=static&limit=1'
/** 查头像框的社区个人页，固定英文界面。 */
const COMMUNITY_PROFILE_URL = 'https://steamcommunity.com/profiles/'

export interface MediaCacheOptions {
  /** 插件数据目录（对应各函数的 data_dir 参数）。 */
  dataDir: string
  transport: HttpTransport
  clock: Clock
  logger?: Logger
  /** Steam Web API 根地址（steam_api_base），留空用官方。 */
  steamApiBase?: string | null
  /** Steam 商店根地址（steam_store_base），留空用官方。 */
  steamStoreBase?: string | null
  /** SteamGridDB 根地址（sgdb_api_base），留空用官方。 */
  sgdbApiBase?: string | null
  /** 内置图片目录，默认 assets/images。 */
  imagesDir?: string
  /** 单次请求超时（毫秒），默认 10000。 */
  timeoutMs?: number
  /** 头像缓存时间（秒，对应 _cache_config["avatar"]），默认 86400；0 = 永不过期。 */
  avatarTtlSeconds?: number | null
  /** 头像框缓存时间（秒，对应 _cache_config["avatar_frame"]），默认 604800；0 = 永不过期。 */
  avatarFrameTtlSeconds?: number | null
  /** 竖版封面缓存时间（秒，对应 _cache_config["cover_vertical"]），默认 0 = 本地存在即有效。 */
  coverVerticalTtlSeconds?: number | null
}

/** 各方法的公共可选参数。 */
export interface MediaRequestOptions {
  /** 取消信号；中止时以 AbortError 拒绝，不会被内部的兜底 catch 吞掉。 */
  signal?: AbortSignal
}

export interface AvatarOptions extends MediaRequestOptions {
  /** 为 true 时忽略缓存重新下载（TTL 为 0 时缓存仍然优先，与原实现一致）。 */
  forceUpdate?: boolean
}

export interface SteamLibraryCoverOptions extends MediaRequestOptions {
  /** 覆盖构造时的 steamApiBase。 */
  steamApiBase?: string | null
}

export interface SgdbVerticalCoverOptions extends MediaRequestOptions {
  /** SteamGridDB API Key；为空时直接返回 null，不发请求。 */
  sgdbApiKey?: string | null
  /** 指定用于搜索的 SteamGridDB 游戏名；为空时用 gameName。 */
  sgdbGameName?: string | null
  /** 按名字搜不到时，用它查 SteamGridDB 游戏名再搜一次。 */
  appid?: string | number | null
  /** 覆盖构造时的 sgdbApiBase。 */
  sgdbApiBase?: string | null
}

export interface CoverOptions extends SgdbVerticalCoverOptions, SteamLibraryCoverOptions {
  /** 为 true 时忽略本地缓存。 */
  forceUpdate?: boolean
  /** Steam Web API Key；提供时优先取 Steam 的 library_capsule_2x 高清竖版封面。 */
  steamApiKey?: string | null
}

export interface HorizontalCoverOptions extends MediaRequestOptions {
  /** 没有 appid 就无法查商店接口，直接返回 null。 */
  appid?: string | number | null
  /** 覆盖构造时的 steamStoreBase。 */
  steamStoreBase?: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 响应里的字段按“字典”取；不是字典时按空字典处理。 */
function toRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

/**
 * SGDB 接口的形状检查：对应原实现里 `data["data"][0]["id"]` 这类直接取值。
 * 形状不对时 Python 抛 KeyError / TypeError 并被外层 except 接住，这里同样抛错，
 * 避免拿着 "None" 之类的值继续发请求。
 */
function expectRecord(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(`SGDB 返回的 ${what} 不是对象: ${pyStr(value)}`)
  return value
}

function expectFirst(value: unknown, what: string): Record<string, unknown> {
  if (!Array.isArray(value) || !isRecord(value[0])) throw new TypeError(`SGDB 返回的 ${what} 不是非空列表`)
  return value[0]
}

/** 原实现把接口里的值直接当地址返回（f-string 化）；这里规范成字符串，假值一律 null。 */
function valueOrNull(value: unknown): string | null {
  return pyTruthy(value) ? pyStr(value) : null
}

/**
 * 对应 urllib.parse.quote(s)（默认 safe='/'）：除字母、数字、`_.-~` 与 `/` 外全部按 UTF-8 百分号编码。
 * encodeURIComponent 不编码 `!'()*` 却会编码 `/`，这里补齐成与 Python 一致的结果。
 */
export function pyQuote(text: string): string {
  return encodeURIComponent(text)
    .replace(/%2F/gi, '/')
    .replace(/[!*'()]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

/** 对应 `base or 默认值` 再 rstrip('/')：取第一个非空地址，去掉末尾的斜杠。 */
function resolveBase(...candidates: (string | null | undefined)[]): string {
  const picked = candidates.find((candidate) => pyTruthy(candidate)) ?? ''
  return picked.replace(/\/+$/, '')
}

export class MediaCache {
  readonly dataDir: string
  private readonly transport: HttpTransport
  private readonly clock: Clock
  private readonly logger: Logger
  private readonly steamApiBase: string | null
  private readonly steamStoreBase: string | null
  private readonly sgdbApiBase: string | null
  private readonly imagesDir: string
  private readonly timeoutMs: number
  private readonly avatarTtlSeconds: number
  private readonly avatarFrameTtlSeconds: number
  private readonly coverVerticalTtlSeconds: number
  /** 头像框地址的内存缓存（对应 _frame_url_cache）：steamid → (地址或 null, 记录时刻)。 */
  private readonly frameUrlCache = new Map<string, { url: string | null; time: number }>()

  constructor(options: MediaCacheOptions) {
    this.dataDir = options.dataDir
    this.transport = options.transport
    this.clock = options.clock
    this.logger = options.logger ?? silentLogger
    this.steamApiBase = options.steamApiBase ?? null
    this.steamStoreBase = options.steamStoreBase ?? null
    this.sgdbApiBase = options.sgdbApiBase ?? null
    this.imagesDir = options.imagesDir ?? IMAGES_DIR
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.avatarTtlSeconds = options.avatarTtlSeconds ?? DEFAULT_AVATAR_TTL_SECONDS
    this.avatarFrameTtlSeconds = options.avatarFrameTtlSeconds ?? DEFAULT_AVATAR_FRAME_TTL_SECONDS
    this.coverVerticalTtlSeconds = options.coverVerticalTtlSeconds ?? DEFAULT_COVER_VERTICAL_TTL_SECONDS
  }

  /**
   * 取头像本地路径并按需下载（对应 get_avatar_path）。没有地址且本地也没有缓存时返回 null。
   */
  async getAvatarPath(steamid: string, url: string | null | undefined, options: AvatarOptions = {}): Promise<string | null> {
    const avatarDir = join(this.dataDir, 'avatars')
    await mkdir(avatarDir, { recursive: true })
    const path = join(avatarDir, `${steamid}.jpg`)
    const refreshInterval = this.avatarTtlSeconds
    const forceUpdate = options.forceUpdate === true
    if (refreshInterval > 0 && existsSync(path) && !forceUpdate) {
      if ((await this.fileAgeSeconds(path)) < refreshInterval) return path
    } else if (refreshInterval === 0 && existsSync(path)) {
      return path
    }
    if (!pyTruthy(url)) return existsSync(path) ? path : null
    try {
      const response = await this.transport.request({ url: pyStr(url), timeoutMs: this.timeoutMs }, options.signal)
      if (response.status === 200) {
        await writeFile(path, toBuffer(response.data))
        return path
      }
    } catch (error) {
      if (isAbortError(error)) throw error
    }
    return existsSync(path) ? path : null
  }

  /**
   * 取头像框地址（对应 get_avatar_frame_url）：先查内存缓存，再抓社区个人页。
   * 没有头像框、页面结构不认识或请求失败都返回 null。
   */
  async getAvatarFrameUrl(steamid: string, options: MediaRequestOptions = {}): Promise<string | null> {
    const cacheTtl = this.avatarFrameTtlSeconds
    const cached = this.frameUrlCache.get(steamid)
    if (cached && (cacheTtl === 0 || this.clock.nowSeconds() - cached.time < cacheTtl)) return cached.url
    try {
      const response = await this.transport.request(
        { url: `${COMMUNITY_PROFILE_URL}${steamid}/?l=english`, timeoutMs: this.timeoutMs, followRedirects: true, responseType: 'text' },
        options.signal,
      )
      if (response.status === 200) {
        const html = typeof response.data === 'string' ? response.data : toBuffer(response.data).toString('utf8')
        const divMatch = /<div class="profile_avatar_frame">([\s\S]*?)<\/div>/.exec(html)
        if (divMatch) {
          const sources = [...divMatch[1]!.matchAll(/srcset="([^"]+)"/g)].map((match) => match[1]!)
          if (sources.length) {
            const result = lastSrcsetUrl(sources[sources.length - 1]!)
            this.frameUrlCache.set(steamid, { url: result, time: this.clock.nowSeconds() })
            this.logger.debug(`[get_avatar_frame_url] 找到头像框: ${result.slice(0, 80)}...`)
            return result
          }
        }
        const profileMatch = /g_rgProfileData\s*=\s*([\s\S]+?});/.exec(html)
        if (profileMatch) {
          try {
            const profile = toRecord(JSON.parse(profileMatch[1]!.replace(/\\\//g, '/')))
            const avatarFrame = profile.avatar_frame
            if (isRecord(avatarFrame) && pyTruthy(avatarFrame.url)) {
              const result = pyStr(avatarFrame.url)
              this.frameUrlCache.set(steamid, { url: result, time: this.clock.nowSeconds() })
              this.logger.debug(`[get_avatar_frame_url] 找到头像框(JSON): ${result.slice(0, 80)}...`)
              return result
            }
          } catch {
            // 与原实现一致：JSON 解析失败就当作没有头像框
          }
        }
        this.frameUrlCache.set(steamid, { url: null, time: this.clock.nowSeconds() })
      }
      this.logger.debug(`[get_avatar_frame_url] 无头像框: steamid=${steamid}`)
    } catch (error) {
      if (isAbortError(error)) throw error
      this.logger.warn(`[get_avatar_frame_url] 异常: ${formatError(error)}`)
    }
    return null
  }

  /**
   * 取头像框图片本地路径并按需下载（对应 get_avatar_frame_path）。
   * 先按 `<steamid>_*.png` 扫描本地缓存；没有新鲜缓存时用 url 下载到 `<steamid>_<url 的 md5 前 12 位>.png`。
   */
  async getAvatarFramePath(steamid: string, url?: string | null, options: MediaRequestOptions = {}): Promise<string | null> {
    const frameDir = join(this.dataDir, 'avatar_frames')
    await mkdir(frameDir, { recursive: true })
    const refreshInterval = this.avatarFrameTtlSeconds
    // 优先本地扫描：检查是否有该 steamid 的缓存文件
    for (const fileName of await readdir(frameDir)) {
      if (!fileName.startsWith(`${steamid}_`) || !fileName.endsWith('.png')) continue
      const cached = join(frameDir, fileName)
      if (refreshInterval > 0 && (await this.fileAgeSeconds(cached)) < refreshInterval) return cached
      if (refreshInterval === 0) return cached
    }
    // 本地无缓存 + 有 URL → 下载
    if (!pyTruthy(url)) return null
    const urlHash = createHash('md5').update(pyStr(url), 'utf8').digest('hex').slice(0, 12)
    const path = join(frameDir, `${steamid}_${urlHash}.png`)
    if (refreshInterval > 0 && existsSync(path) && (await this.fileAgeSeconds(path)) < refreshInterval) return path
    if (refreshInterval === 0 && existsSync(path)) return path
    try {
      const response = await this.transport.request({ url: pyStr(url), timeoutMs: this.timeoutMs }, options.signal)
      if (response.status === 200) {
        await writeFile(path, toBuffer(response.data))
        return path
      }
    } catch (error) {
      if (isAbortError(error)) throw error
    }
    return existsSync(path) ? path : null
  }

  /**
   * 渲染器取头像框的固定两步（原实现里在 5 处重复的 resolve_avatar_frame / _resolve_frame）：
   * 先取本地缓存，没有再查地址并下载。
   */
  async resolveAvatarFrame(steamid: string, options: MediaRequestOptions = {}): Promise<string | null> {
    const path = await this.getAvatarFramePath(steamid, null, options)
    if (path) return path
    const frameUrl = await this.getAvatarFrameUrl(steamid, options)
    if (!frameUrl) return null
    return this.getAvatarFramePath(steamid, frameUrl, options)
  }

  /**
   * Steam 的高清竖版封面地址（对应 get_steam_library_cover_url）：经 IStoreBrowseService 取
   * library_capsule_2x，拼成素材 CDN 地址。没有 appid / Key、接口失败或没有该字段时返回 null。
   */
  async getSteamLibraryCoverUrl(
    appid: string | number | null,
    apiKey: string | null,
    options: SteamLibraryCoverOptions = {},
  ): Promise<string | null> {
    if (!pyTruthy(appid) || !pyTruthy(apiKey)) return null
    const appidText = pyStr(appid)
    const inputJson = {
      ids: [{ appid: appidText }],
      context: { language: 'schinese', country_code: 'CN' },
      data_request: { include_assets: true },
    }
    try {
      const browseUrl = new URL(
        `${resolveBase(options.steamApiBase, this.steamApiBase, DEFAULT_STEAM_API_BASE)}/IStoreBrowseService/GetItems/v1/`,
      )
      browseUrl.searchParams.set('key', pyStr(apiKey))
      browseUrl.searchParams.set('input_json', JSON.stringify(inputJson))
      const response = await this.transport.request(
        { url: browseUrl.toString(), timeoutMs: this.timeoutMs, responseType: 'text' },
        options.signal,
      )
      if (response.status !== 200) {
        this.logger.debug(`[get_steam_library_cover_url] Steam 接口请求失败: appid=${appidText}, 状态码=${response.status}`)
        return null
      }
      // 与原实现一致：先看状态码，状态码不是 200 时不解析响应体（错误页通常不是 JSON）
      const storeItems = toRecord(toRecord(parseJson(response.data)).response).store_items
      const items = Array.isArray(storeItems) ? storeItems : []
      const appidOf = (entry: Record<string, unknown>): unknown => (Object.hasOwn(entry, 'appid') ? entry.appid : entry.id)
      const item = items.find((entry) => isRecord(entry) && pyStr(appidOf(entry)) === appidText)
      const assetsPath = toRecord(toRecord(item).assets).library_capsule_2x
      if (!pyTruthy(assetsPath)) {
        this.logger.debug(`[get_steam_library_cover_url] 未获取到 library_capsule_2x 字段: appid=${appidText}`)
        return null
      }
      return `${STEAM_STORE_ASSET_BASE}/${appidText}/${pyQuote(pyStr(assetsPath))}`
    } catch (error) {
      if (isAbortError(error)) throw error
      this.logger.warn(`[get_steam_library_cover_url] Steam 接口异常: appid=${appidText}, 异常类型=${typeName(error)}`)
      return null
    }
  }

  /**
   * SteamGridDB 的竖版封面地址（对应 game_start.py 的 get_sgdb_vertical_cover）。
   * 按（可指定的）游戏名自动补全搜游戏 → 取 600x900 静态封面，前 3 个里优先静态；
   * 搜不到或没有封面时用 appid 查 SteamGridDB 游戏名再搜一次。没有 Key 直接返回 null。
   */
  async getSgdbVerticalCover(gameName: string, options: SgdbVerticalCoverOptions = {}): Promise<string | null> {
    const apiKey = options.sgdbApiKey ?? null
    if (!pyTruthy(apiKey)) return null
    const headers = { Authorization: `Bearer ${pyStr(apiKey)}` }
    const searchName = pyTruthy(options.sgdbGameName) ? options.sgdbGameName : gameName
    const sgdbBase = resolveBase(options.sgdbApiBase, this.sgdbApiBase, DEFAULT_SGDB_API_BASE)
    const hasAppid = pyTruthy(options.appid)
    const appidText = pyStr(options.appid ?? null)
    const signal = options.signal
    try {
      const searchUrl = `${sgdbBase}/api/v2/search/autocomplete/${pyQuote(pyStr(searchName))}`
      const data = expectRecord(await this.fetchJson(searchUrl, { headers, signal }), '搜索结果')
      if (!pyTruthy(data.success) || !pyTruthy(data.data)) {
        if (hasAppid) return await this.sgdbFallbackByAppid(sgdbBase, appidText, headers, 'SGDB兜底', signal)
        this.logger.debug(`[SGDB兜底] 兜底流程未查到封面 appid=${appidText}`)
        return null
      }
      const sgdbGameId = pyStr(expectFirst(data.data, '搜索结果 data').id)
      const gridUrl = `${sgdbBase}/api/v2/grids/game/${sgdbGameId}${SGDB_GRID_QUERY}`
      const data2 = expectRecord(await this.fetchJson(gridUrl, { headers, signal }), '封面列表')
      if (!pyTruthy(data2.success) || !pyTruthy(data2.data)) {
        this.logger.debug(`[SGDB主查] 查到游戏但未查到封面 sgdb_game_id=${sgdbGameId}`)
        if (hasAppid) return await this.sgdbFallbackByAppid(sgdbBase, appidText, headers, 'SGDB主查兜底', signal)
        this.logger.debug(`[SGDB主查兜底] 兜底流程未查到封面 appid=${appidText}`)
        return null
      }
      // 遍历前3个封面，优先选静态
      const grids = (Array.isArray(data2.data) ? data2.data : []).slice(0, 3)
      for (const [index, grid] of grids.entries()) {
        const entry = toRecord(grid)
        const gridUrlHere = valueOrNull(entry.url)
        this.logger.debug(`[SGDB遍历] idx=${index} type=${pyStr(entry.type)} url=${pyStr(gridUrlHere)}`)
        if (entry.type === 'static') {
          this.logger.debug(`[SGDB遍历] 选中静态封面: ${pyStr(gridUrlHere)}`)
          return gridUrlHere
        }
      }
      // 如果没有静态，返回第一个可用封面
      const first = grids.length ? valueOrNull(toRecord(grids[0]).url) : null
      this.logger.debug(`[SGDB遍历] 未找到静态，返回第一个封面: ${pyStr(first)}`)
      return first
    } catch (error) {
      if (isAbortError(error)) throw error
      this.logger.warn(`[get_sgdb_vertical_cover] SGDB API异常: ${formatError(error)}`)
      return null
    }
  }

  /**
   * 竖版封面本地路径（对应 get_cover_path）。有 Steam Key 时先取 library_capsule_2x，
   * 失败再取 SteamGridDB，仍失败回退到内置的 missingcover.jpg（连它也不存在时返回 null）。
   */
  async getCoverPath(gameid: string, gameName: string, options: CoverOptions = {}): Promise<string | null> {
    const signal = options.signal
    const coverDir = join(this.dataDir, 'covers_v')
    await mkdir(coverDir, { recursive: true })
    const steamPath = join(coverDir, `${gameid}_library_capsule_2x.jpg`)
    const fallbackPath = join(coverDir, `${gameid}.jpg`)
    // 只在本地不存在时才云端获取
    const coverRefresh = this.coverVerticalTtlSeconds
    const forceUpdate = options.forceUpdate === true
    const isCacheValid = async (path: string): Promise<boolean> => {
      if (forceUpdate || !existsSync(path)) return false
      return coverRefresh === 0 || (await this.fileAgeSeconds(path)) < coverRefresh
    }

    const steamApiKey = options.steamApiKey ?? null
    if (pyTruthy(steamApiKey) && (await isCacheValid(steamPath))) return steamPath

    const steamAppid = pyTruthy(options.appid) ? (options.appid as string | number) : gameid
    if (pyTruthy(steamApiKey)) {
      const url = await this.getSteamLibraryCoverUrl(steamAppid, steamApiKey, { steamApiBase: options.steamApiBase, signal })
      if (url) {
        try {
          const response = await this.transport.request({ url, timeoutMs: this.timeoutMs }, signal)
          if (response.status === 200) {
            await writeFile(steamPath, toBuffer(response.data))
            this.logger.debug(`[get_cover_path] Steam library_capsule_2x 下载成功: ${gameid} -> ${steamPath}`)
            return steamPath
          }
        } catch (error) {
          if (isAbortError(error)) throw error
          this.logger.warn(`[get_cover_path] Steam library_capsule_2x 下载异常: ${formatError(error)} url=${url}`)
        }
      }
    }

    if (await isCacheValid(fallbackPath)) return fallbackPath
    const url = await this.getSgdbVerticalCover(gameName, {
      sgdbApiKey: options.sgdbApiKey ?? null,
      sgdbGameName: options.sgdbGameName ?? null,
      appid: steamAppid,
      sgdbApiBase: options.sgdbApiBase ?? null,
      signal,
    })
    if (url) {
      try {
        const response = await this.transport.request({ url, timeoutMs: this.timeoutMs }, signal)
        if (response.status === 200) {
          await writeFile(fallbackPath, toBuffer(response.data))
          this.logger.debug(`[get_cover_path] SteamGridDB 下载成功: ${gameid} -> ${fallbackPath}`)
          return fallbackPath
        }
      } catch (error) {
        if (isAbortError(error)) throw error
        this.logger.warn(`[get_cover_path] SteamGridDB 下载异常: ${formatError(error)} url=${url}`)
      }
    }
    // SGDB 未收录或下载失败时，使用 missingcover.jpg
    this.logger.debug(`[get_cover_path] SGDB未收录或下载失败: ${gameid} ${pyStr(gameName)}，使用默认封面`)
    const missingCover = join(this.imagesDir, 'missingcover.jpg')
    return existsSync(missingCover) ? missingCover : null
  }

  /**
   * 横版封面本地路径（对应 get_horizontal_cover_path）：本地存在就直接用，
   * 否则经商店 appdetails 取 header_image 下载。没有 appid 时返回 null。
   */
  async getHorizontalCoverPath(gameid: string, options: HorizontalCoverOptions = {}): Promise<string | null> {
    const coverDir = join(this.dataDir, 'covers_h')
    await mkdir(coverDir, { recursive: true })
    const path = join(coverDir, `${gameid}.jpg`)
    if (existsSync(path)) return path
    if (!pyTruthy(options.appid)) return null
    const appidText = pyStr(options.appid)
    try {
      const storeBase = resolveBase(options.steamStoreBase, this.steamStoreBase, DEFAULT_STEAM_STORE_BASE)
      const url = `${storeBase}/api/appdetails?appids=${appidText}&l=schinese`
      const response = await this.transport.request(
        { url, timeoutMs: this.timeoutMs, responseType: 'text' },
        options.signal,
      )
      if (response.status !== 200) return existsSync(path) ? path : null
      // 与原实现一致：先看状态码，再 resp.json()；解析失败走下面的 catch
      const headerImage = toRecord(toRecord(toRecord(parseJson(response.data))[appidText]).data).header_image
      if (!pyTruthy(headerImage)) return existsSync(path) ? path : null
      const image = await this.transport.request({ url: pyStr(headerImage), timeoutMs: this.timeoutMs }, options.signal)
      if (image.status === 200) {
        await writeFile(path, toBuffer(image.data))
        this.logger.debug(`[get_horizontal_cover_path] 下载成功: ${gameid} -> ${path}`)
        return path
      }
    } catch (error) {
      if (isAbortError(error)) throw error
      this.logger.warn(`[get_horizontal_cover_path] 获取横版封面异常: ${formatError(error)}`)
    }
    return existsSync(path) ? path : null
  }

  /** SGDB 按名字搜不到时的兜底：用 appid 查游戏名再搜一次封面（对应两段重复的兜底代码，只有日志前缀不同）。 */
  private async sgdbFallbackByAppid(
    sgdbBase: string,
    appidText: string,
    headers: Record<string, string>,
    logPrefix: string,
    signal: AbortSignal | undefined,
  ): Promise<string | null> {
    this.logger.debug(`[${logPrefix}] appid=${appidText}，尝试通过appid查SGDB name`)
    const gameUrl = `${sgdbBase}/api/v2/games/steam/${appidText}`
    const dataGame = expectRecord(await this.fetchJson(gameUrl, { headers, signal }), '游戏信息')
    if (pyTruthy(dataGame.success) && pyTruthy(dataGame.data)) {
      const sgdbName = valueOrNull(expectRecord(dataGame.data, '游戏信息 data').name)
      if (sgdbName) {
        this.logger.debug(`[${logPrefix}] appid=${appidText}，查到SGDB name=${sgdbName}，再次尝试查封面`)
        // 与主查不同：这里的搜索名原实现没有做 URL 编码，保持原样
        const searchUrl = `${sgdbBase}/api/v2/search/autocomplete/${sgdbName}`
        const data2 = expectRecord(await this.fetchJson(searchUrl, { headers, signal }), '搜索结果')
        if (pyTruthy(data2.success) && pyTruthy(data2.data)) {
          const sgdbGameId = pyStr(expectFirst(data2.data, '搜索结果 data').id)
          const gridUrl = `${sgdbBase}/api/v2/grids/game/${sgdbGameId}${SGDB_GRID_QUERY}`
          const data3 = expectRecord(await this.fetchJson(gridUrl, { headers, signal }), '封面列表')
          if (pyTruthy(data3.success) && pyTruthy(data3.data)) {
            const coverUrl = valueOrNull(expectFirst(data3.data, '封面列表 data').url)
            if (coverUrl) {
              this.logger.debug(`[${logPrefix}] 成功获取到封面: ${coverUrl}`)
              return coverUrl
            }
          }
        }
        this.logger.debug(`[${logPrefix}] 通过SGDB name未查到封面: ${sgdbName}`)
      }
    }
    this.logger.debug(`[${logPrefix}] 兜底流程未查到封面 appid=${appidText}`)
    return null
  }

  private async fetchJson(
    url: string,
    options: { headers?: Record<string, string>; signal?: AbortSignal },
  ): Promise<unknown> {
    const response = await this.transport.request(
      { url, method: 'GET', headers: options.headers, timeoutMs: this.timeoutMs, responseType: 'json' },
      options.signal,
    )
    return response.data
  }

  /** 文件修改时间距现在多少秒（对应 time.time() - os.path.getmtime(path)）。 */
  private async fileAgeSeconds(path: string): Promise<number> {
    return (this.clock.nowMs() - (await stat(path)).mtimeMs) / 1000
  }
}

function toBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (typeof data === 'string') return Buffer.from(data, 'utf8')
  if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  throw new TypeError(`接口返回的不是二进制内容: ${typeName(data)}`)
}

/** 对应 `resp.json()`：对应响应里的文本解析成 JSON，不是合法 JSON 时抛 SyntaxError（对应 JSONDecodeError）。 */
function parseJson(data: unknown): unknown {
  return JSON.parse(typeof data === 'string' ? data : toBuffer(data).toString('utf8'))
}

/** Python `type(e).__name__`：日志里“异常类型”的写法与原实现一致。 */
function typeName(error: unknown): string {
  if (error instanceof Error) {
    const constructorName = error.constructor?.name
    return constructorName && constructorName !== 'Error' ? constructorName : error.name || 'Error'
  }
  return typeof error
}

/** srcset 的最后一个候选地址（去掉 `2x` 这样的描述符）。 */
function lastSrcsetUrl(srcset: string): string {
  const candidates = srcset
    .split(',')
    .map((candidate) => candidate.trim())
    .filter((candidate) => candidate.length > 0)
  const last = candidates[candidates.length - 1]
  return last ? last.split(/\s+/)[0]! : ''
}
