/**
 * Steam Web API 客户端：玩家状态（单个 / 批量）、游戏库、ID 解析、游戏名与在线人数。
 *
 * 对应原插件 src/infrastructure/clients/steam.py 里 SteamClientMixin 的 Web API 部分。商店相关的请求
 * （评价、详情、区价）在 store.ts，排行卡用的胶囊封面在 covers.ts。
 *
 * 与原实现的差别：
 * - Python 每次请求都新建 httpx 客户端；这里统一走注入的 HttpTransport，连接池、代理、CA 都在那里配置。
 * - 新增可选的 AbortSignal：中止时一律以 AbortError 拒绝，不再重试（原实现没有取消机制）。
 * - 响应体先取文本再自行解析，这样 HTTP 状态判断先于 JSON 解析——与 Python 一致，
 *   否则 429 / 5xx 的非 JSON 错误页会被误报成解析失败。
 *
 * 安全：API Key 只出现在请求参数里，客户端自己打的日志不含 URL。
 */
import { createAbortError, isAbortError } from '../../application/ports/clock.js'
import type { Clock } from '../../application/ports/clock.js'
import { pyIsDigit, pyStr, pyToAsciiDigits, pyTruthy } from '../../domain/pyCompat.js'
import { isRecord, pyGet, pyIntValue, pyIsInt } from '../../domain/pyObject.js'
import { pyRepr, pyTypeName } from '../../domain/pyRepr.js'
import type { PlayerSnapshot } from '../../domain/types.js'
import { isEmptyGameId } from '../../domain/types.js'
import type { HttpTransport } from '../http/client.js'
import type { Logger } from '../logging/logger.js'
import { formatError } from '../logging/redact.js'
import { OwnedGamesInvisible, OwnedGamesRateLimited, SteamClientError } from './errors.js'

export const DEFAULT_STEAM_API_BASE = 'https://api.steampowered.com'
export const DEFAULT_STEAM_STORE_BASE = 'https://store.steampowered.com'
export const DEFAULT_RETRY_TIMES = 3
/** GetPlayerSummaries 单次最多 100 个 SteamID。 */
export const STATUS_BATCH_SIZE = 100
/** SteamID64 = SteamID32（好友码）+ 这个基数。 */
const FRIEND_CODE_BASE = 76561197960265728n
const UNKNOWN_GAME_NAME = '未知游戏'

/** 各请求的超时（毫秒），对应原实现里 `httpx.AsyncClient(timeout=N)` 的 N 秒。 */
const TIMEOUT_STATUS_MS = 15_000
const TIMEOUT_OWNED_GAMES_MS = 20_000
const TIMEOUT_NAME_MS = 10_000

export interface SteamClientOptions {
  transport: HttpTransport
  clock: Clock
  logger: Logger
  /** Steam Web API Key。为空时状态查询直接返回空结果、游戏库与摘要接口抛错。 */
  apiKey: string
  /** Web API 根地址，默认官方。 */
  apiBaseUrl?: string
  /** 商店根地址，默认官方；这里只用它的 appdetails 取游戏名。 */
  storeBaseUrl?: string
  /** 重试次数，对应配置 retry_times。 */
  retryTimes?: number
}

/** 游戏库接口返回的单条游戏记录；`appid` 一定是整数，其余字段随 include_appinfo 而定。 */
export interface OwnedGame {
  appid: number
  [key: string]: unknown
}

/** `(config.get(key) or DEFAULT).rstrip("/")` 的等价：空值回退到官方地址，去掉末尾的斜杠。 */
export function normalizeBaseUrl(raw: string | null | undefined, fallback: string): string {
  const base = pyTruthy(raw) ? pyStr(raw) : fallback
  return base.replace(/\/+$/, '')
}

/** Python `str(e)`：异常取 message，其余按 str() 规则。 */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : pyStr(error)
}

/**
 * 调用方已经中止时统一抛出 AbortError：传输层给的已经是 AbortError 就原样抛出，
 * 否则把底层错误换成 AbortError——中止才是失败的真实原因，重试循环与调用方都按它识别。
 */
function rethrowIfAborted(error: unknown, signal?: AbortSignal): void {
  if (isAbortError(error)) throw error
  if (signal?.aborted) throw createAbortError(signal.reason)
}

/** 取字段并把“缺失”统一成 null，对应 `player.get(key)` 的 None。 */
function field(obj: unknown, key: string): unknown {
  return pyGet(obj, key) ?? null
}

type AttemptOutcome<T> = { ok: true; value: T } | { ok: false; error: unknown }

interface AttemptOptions {
  signal?: AbortSignal
  /** 命中后立即抛出、不再重试的错误（例如不应重试的业务异常）。 */
  fatal?: (error: unknown) => boolean
}

export class SteamClient {
  private readonly transport: HttpTransport
  private readonly clock: Clock
  private readonly logger: Logger
  private readonly apiKey: string
  private readonly apiBaseUrl: string
  private readonly storeBaseUrl: string
  private readonly retryTimes: number
  /** 游戏名缓存：get_game_names 存 [中文名, 英文名]，get_chinese_game_name 存单个名字。 */
  private readonly gameNameCache = new Map<string, string | [string, string]>()

  constructor(options: SteamClientOptions) {
    this.transport = options.transport
    this.clock = options.clock
    this.logger = options.logger
    this.apiKey = options.apiKey ?? ''
    this.apiBaseUrl = normalizeBaseUrl(options.apiBaseUrl, DEFAULT_STEAM_API_BASE)
    this.storeBaseUrl = normalizeBaseUrl(options.storeBaseUrl, DEFAULT_STEAM_STORE_BASE)
    this.retryTimes = options.retryTimes ?? DEFAULT_RETRY_TIMES
  }

  private apiUrl(path: string, params: Record<string, string>): string {
    return `${this.apiBaseUrl}${path}?${new URLSearchParams(params)}`
  }

  private storeUrl(path: string, params: Record<string, string>): string {
    return `${this.storeBaseUrl}${path}?${new URLSearchParams(params)}`
  }

  /**
   * 按 times 次逐次尝试，失败间隔 1、2、4… 秒（原实现的 `delay = 1; delay *= 2`）。
   * 返回最后一次的错误而不是抛出，由调用方决定日志与结果。
   */
  private async attempt<T>(
    times: number,
    run: () => Promise<T>,
    onAttemptFailed?: (error: unknown, attempt: number) => void,
    options: AttemptOptions = {},
  ): Promise<AttemptOutcome<T>> {
    let delay = 1
    let lastError: unknown
    for (let attempt = 0; attempt < times; attempt++) {
      try {
        return { ok: true, value: await run() }
      } catch (error) {
        lastError = error
        rethrowIfAborted(error, options.signal)
        if (options.fatal?.(error)) throw error
        onAttemptFailed?.(error, attempt)
        if (attempt < times - 1) await this.clock.sleep(delay * 1000, options.signal)
        delay *= 2
      }
    }
    return { ok: false, error: lastError }
  }

  /** GET、要求 200、再解析 JSON；非 200 时抛出 `HTTP <状态码>`。 */
  private async getJson(url: string, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const response = await this.transport.request<string>({ url, timeoutMs, responseType: 'text' }, signal)
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`)
    return JSON.parse(response.data)
  }

  /** 获取 Steam 玩家原始摘要，由应用层负责字段本地化与展示。失败时抛 SteamClientError。 */
  async fetchPlayerSummary(steamId: string, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
    if (!this.apiKey) throw new SteamClientError('未配置 Steam API Key')
    const url = this.apiUrl('/ISteamUser/GetPlayerSummaries/v2/', { key: this.apiKey, steamids: steamId })
    try {
      const response = await this.transport.request<string>(
        { url, timeoutMs: TIMEOUT_STATUS_MS, responseType: 'text' },
        signal,
      )
      // raise_for_status()：只把 4xx / 5xx 当错误。
      if (response.status >= 400) {
        throw new Error(`HTTP status ${response.status} for: ${new URL(url).pathname}`)
      }
      const data: unknown = JSON.parse(response.data)
      const responseRecord = pyGet(data, 'response', {})
      const players = pyGet(responseRecord, 'players', [])
      if (!pyTruthy(players)) return null
      if (!Array.isArray(players)) {
        throw new TypeError(`'${pyTypeName(players)}' object is not subscriptable`)
      }
      return isRecord(players[0]) ? players[0] : null
    } catch (error) {
      rethrowIfAborted(error, signal)
      this.logger.warn(`获取 Steam 玩家摘要失败: ${formatError(error)} (SteamID: ${steamId})`)
      throw new SteamClientError(`Steam API 请求失败: ${formatError(error)}`, { cause: error })
    }
  }

  /** 拉取单个玩家的 Steam 状态，失败自动重试多次并指数退避；全部失败返回 null。 */
  async fetchPlayerStatus(steamId: string, retry?: number, signal?: AbortSignal): Promise<PlayerSnapshot | null> {
    const times = retry ?? this.retryTimes
    const url = this.apiUrl('/ISteamUser/GetPlayerSummaries/v2/', { key: this.apiKey, steamids: steamId })
    const outcome = await this.attempt(
      times,
      async () => {
        const data = await this.getJson(url, TIMEOUT_STATUS_MS, signal)
        const responseData = pyGet(data, 'response')
        if (!isRecord(responseData)) {
          throw new Error(
            `Steam 返回异常响应（类型=${pyTypeName(responseData)}，值=${pyRepr(responseData)}），疑似 API Key 无效或触发限流`,
          )
        }
        if (!pyTruthy(pyGet(responseData, 'players'))) throw new Error('响应中无玩家数据')
        const players = pyGet(responseData, 'players')
        if (!Array.isArray(players)) {
          throw new TypeError(`'${pyTypeName(players)}' object is not subscriptable`)
        }
        return toPlayerStatus(players[0])
      },
      (error, attempt) =>
        this.logger.warn(`拉取 Steam 状态失败: ${formatError(error)} (SteamID: ${steamId}, 第${attempt + 1}次重试)`),
      { signal },
    )
    if (!outcome.ok) {
      this.logger.error(`SteamID ${steamId} 状态获取失败，已重试${times}次`)
      return null
    }
    return outcome.value
  }

  /**
   * 批量拉取多个玩家的 Steam 状态（单次请求最多 100 个 ID）。
   * 返回 {steamid: status}，缺失或失败的 sid 不在结果里。
   * Steam GetPlayerSummaries/v2 支持逗号分隔的 steamids，一次最多 100 个，
   * 相比逐个请求可大幅降低 API 调用次数，避免触发 Steam 限流（429 / x-eresult:84）。
   *
   * 某一批重试耗尽后跳过这一批，不回退到逐个查询（避免把主循环拖死）。
   */
  async fetchPlayerStatusesBatch(
    steamIds: readonly string[],
    retry?: number,
    signal?: AbortSignal,
  ): Promise<Map<string, PlayerSnapshot>> {
    const result = new Map<string, PlayerSnapshot>()
    if (steamIds.length === 0 || !this.apiKey) return result
    const times = retry ?? this.retryTimes
    for (let start = 0; start < steamIds.length; start += STATUS_BATCH_SIZE) {
      const batch = steamIds.slice(start, start + STATUS_BATCH_SIZE)
      const url = this.apiUrl('/ISteamUser/GetPlayerSummaries/v2/', {
        key: this.apiKey,
        steamids: batch.join(','),
      })
      const outcome = await this.attempt(
        times,
        async () => {
          const data = await this.getJson(url, TIMEOUT_STATUS_MS, signal)
          let responseData: unknown = pyGet(data, 'response')
          if (!isRecord(responseData)) {
            this.logger.warn(
              `[批量查询] Steam 返回异常响应（类型=${pyTypeName(responseData)}，值=${pyRepr(responseData)}），疑似 API Key 无效或触发限流，本批降级处理`,
            )
            responseData = {}
          }
          const players = pyTruthy(pyGet(responseData, 'players')) ? pyGet(responseData, 'players') : []
          if (!Array.isArray(players)) {
            throw new TypeError(`'${pyTypeName(players)}' object is not iterable`)
          }
          for (const player of players) {
            const sid = pyGet(player, 'steamid')
            if (pyTruthy(sid) && batch.includes(sid as string)) {
              result.set(sid as string, toPlayerStatus(player))
            }
          }
          const missing = batch.filter((sid) => !result.has(sid))
          if (missing.length) {
            this.logger.warn(`[批量查询] 以下 SteamID 在响应中缺失（可能无效/隐私）: ${pyRepr(missing)}`)
          }
          return result
        },
        (error, attempt) =>
          this.logger.warn(
            `[批量查询] 失败: ${formatError(error)} (本批 ${batch.length} 个 ID, 第${attempt + 1}次重试)`,
          ),
        { signal },
      )
      if (!outcome.ok && times > 0) {
        this.logger.error(
          `[批量查询] 本批彻底失败，跳过本轮（不再串行单查，避免把主循环拖死）: ${batch.length} 个 ID`,
        )
      }
    }
    return result
  }

  /**
   * 读取玩家可见的完整游戏库（IPlayerService/GetOwnedGames/v1，无分页）。
   *
   * - 返回数组：每项至少含 appid；include_appinfo=true 时附带 name 等字段；
   * - 空库返回 []；「游戏详情」私密时抛 OwnedGamesInvisible（不得当作空库处理）；
   * - HTTP 429 抛 OwnedGamesRateLimited，由调用方统一退避；
   * - 其余网络/协议失败按 retryTimes 指数退避重试，最终抛 SteamClientError。
   */
  async fetchOwnedGames(
    steamId: string,
    includeAppinfo = false,
    includePlayedFreeGames = true,
    retry?: number,
    signal?: AbortSignal,
  ): Promise<OwnedGame[]> {
    if (!this.apiKey) throw new SteamClientError('未配置 Steam API Key')
    const sid = (pyTruthy(steamId) ? pyStr(steamId) : '').trim()
    if (!pyIsDigit(sid)) throw new SteamClientError('SteamID 格式无效')
    const url = this.apiUrl('/IPlayerService/GetOwnedGames/v1/', {
      key: this.apiKey,
      steamid: sid,
      include_appinfo: includeAppinfo ? '1' : '0',
      include_played_free_games: includePlayedFreeGames ? '1' : '0',
    })
    const times = retry ?? this.retryTimes
    const outcome = await this.attempt(
      times,
      async () => {
        const response = await this.transport.request<string>(
          { url, timeoutMs: TIMEOUT_OWNED_GAMES_MS, responseType: 'text' },
          signal,
        )
        if (response.status === 429) throw new OwnedGamesRateLimited('Steam 游戏库接口请求受限（HTTP 429）')
        if (response.status >= 500) throw new Error(`HTTP ${response.status}`)
        if (response.status !== 200) {
          throw new SteamClientError(`Steam 游戏库请求失败（HTTP ${response.status}）`)
        }
        let payload: unknown
        try {
          payload = pyGet(JSON.parse(response.data), 'response')
        } catch (error) {
          throw new Error(`响应 JSON 解析失败: ${error instanceof SyntaxError ? 'JSONDecodeError' : 'AttributeError'}`, {
            cause: error,
          })
        }
        if (!isRecord(payload)) throw new Error(`响应结构异常（类型=${pyTypeName(payload)}）`)
        const games = payload.games
        const count = payload.game_count
        if (Array.isArray(games)) {
          // 个别账号存在下架/未审核条目导致计数不一致：仅告警，按实际列表处理
          if (pyIsInt(count) && pyIntValue(count) !== games.length) {
            this.logger.warn(
              `[游戏库] game_count 与列表长度不一致: ${pyStr(count)} != ${games.length} (SteamID: ${sid})`,
            )
          }
          return games.filter((game): game is OwnedGame => isRecord(game) && pyIsInt(game.appid))
        }
        if (pyIsInt(count) && pyIntValue(count) === 0) return []
        if (!('game_count' in payload)) throw new OwnedGamesInvisible()
        throw new Error(`响应缺少游戏列表（game_count=${pyRepr(count)}）`)
      },
      (error, attempt) =>
        this.logger.warn(`读取 Steam 游戏库失败: ${formatError(error)} (SteamID: ${sid}, 第${attempt + 1}次尝试)`),
      { signal, fatal: (error) => error instanceof SteamClientError },
    )
    if (!outcome.ok) {
      throw new SteamClientError('Steam 游戏库请求失败', outcome.error !== undefined ? { cause: outcome.error } : undefined)
    }
    return outcome.value
  }

  /**
   * 将多种格式的 Steam 输入统一解析为 17 位 SteamID64。支持：
   * - 17 位纯数字 SteamID64
   * - https://steamcommunity.com/profiles/<steamid64>
   * - https://steamcommunity.com/id/<vanity>（自定义 ID，调 ResolveVanityURL）
   * - https://s.team/p/<steamid64> 或 s.team/p/<steamid64>
   * - 10 位以内数字（SteamID32 + 76561197960265728 = SteamID64）
   * 解析失败返回 null。
   */
  async resolveSteamInput(raw: unknown, signal?: AbortSignal): Promise<string | null> {
    if (typeof raw !== 'string' || !pyTruthy(raw)) return null
    const s = raw.trim()
    // 1) 纯 17 位数字
    if (pyIsDigit(s) && s.length === 17) return s
    // 2) URL：提取路径段
    const lowered = s.toLowerCase()
    if (lowered.includes('steamcommunity.com') || lowered.includes('s.team/p/')) {
      // 去掉 query 和 fragment
      const path = s.split('?')[0].split('#')[0].replace(/\/+$/, '')
      const segments = path.split('/')
      // 例: https://steamcommunity.com/profiles/76561198xxx
      //     https://steamcommunity.com/id/customname
      //     https://s.team/p/76561198xxx
      if (segments.length >= 2) {
        const last = segments[segments.length - 1]
        const last2 = segments[segments.length - 2]
        if (last2 === 'profiles' && pyIsDigit(last) && last.length === 17) return last
        if (last2 === 'id' && last) return this.resolveVanityUrl(last, signal)
        // s.team/p/<id>
        if (lowered.includes('s.team') && pyIsDigit(last) && last.length === 17) return last
      }
    }
    // 3) 好友码（SteamID32）。基数超过 2^53，必须用整数运算。
    if (pyIsDigit(s) && s.length <= 10) {
      const steamId64 = (BigInt(pyToAsciiDigits(s)) + FRIEND_CODE_BASE).toString()
      if (steamId64.length === 17) return steamId64
    }
    return null
  }

  /** 调用 Steam ResolveVanityURL 接口把自定义 ID 转成 SteamID64；任何失败都只记日志并返回 null。 */
  private async resolveVanityUrl(vanity: string, signal?: AbortSignal): Promise<string | null> {
    if (!this.apiKey || !vanity) return null
    const url = this.apiUrl('/ISteamUser/ResolveVanityURL/v1/', { key: this.apiKey, vanityurl: vanity })
    try {
      const response = await this.transport.request<string>(
        { url, timeoutMs: TIMEOUT_STATUS_MS, responseType: 'text' },
        signal,
      )
      if (response.status !== 200) {
        this.logger.warn(`[vanity解析] HTTP ${response.status} (vanity=${vanity})`)
        return null
      }
      const data: unknown = JSON.parse(response.data)
      const responseData = pyGet(data, 'response')
      const record = isRecord(responseData) ? responseData : {}
      const success = pyGet(record, 'success', 0)
      const steamId = pyGet(record, 'steamid')
      // Python 的 `success == 1` 对 True 和 1.0 同样成立。
      if ((success === 1 || success === true) && pyTruthy(steamId)) return steamId as string
      this.logger.warn(`[vanity解析] 失败 success=${pyStr(success)} (vanity=${vanity})`)
      return null
    } catch (error) {
      rethrowIfAborted(error, signal)
      this.logger.warn(`[vanity解析] 异常: ${errorText(error)} (vanity=${vanity})`)
      return null
    }
  }

  /** 请求 appdetails 并取出 data.name；响应形态不对时抛错（对应原实现的 AttributeError）。 */
  private async fetchStoreName(gid: string, lang: string, signal?: AbortSignal): Promise<unknown> {
    const url = this.storeUrl('/api/appdetails', { appids: gid, l: lang })
    const response = await this.transport.request<string>(
      { url, timeoutMs: TIMEOUT_NAME_MS, responseType: 'text' },
      signal,
    )
    const data: unknown = JSON.parse(response.data)
    return pyGet(pyGet(pyGet(data, gid, {}), 'data', {}), 'name')
  }

  /**
   * 优先通过 Steam 商店 API 获取游戏中文名（l=schinese），若无则返回英文名（l=en），
   * 最后才返回 fallbackName 或“未知游戏”。查不到时不写缓存，让下次还能重试。
   */
  async getChineseGameName(gameid: unknown, fallbackName?: string | null, signal?: AbortSignal): Promise<string> {
    const fallback = pyTruthy(fallbackName) ? pyStr(fallbackName) : UNKNOWN_GAME_NAME
    // 与原实现的差别：这里用 isEmptyGameId()，"0" 也视为没有 gameid，省掉一次必然查不到的商店请求。
    if (isEmptyGameId(gameid)) return fallback
    const gid = pyStr(gameid)
    const cached = this.gameNameCache.get(gid)
    if (cached !== undefined) {
      // get_game_names 会缓存 [中文名, 英文名]，需取中文名
      if (Array.isArray(cached)) {
        return pyTruthy(cached[0]) ? cached[0] : cached.length > 1 ? cached[1] : UNKNOWN_GAME_NAME
      }
      return cached
    }
    // 优先查中文名（l=schinese），再查英文名（l=en）
    try {
      const nameZh = await this.fetchStoreName(gid, 'schinese', signal)
      if (pyTruthy(nameZh)) {
        this.gameNameCache.set(gid, nameZh as string)
        return nameZh as string
      }
      const nameEn = await this.fetchStoreName(gid, 'en', signal)
      if (pyTruthy(nameEn)) {
        this.gameNameCache.set(gid, nameEn as string)
        return nameEn as string
      }
    } catch (error) {
      rethrowIfAborted(error, signal)
      this.logger.warn(`获取游戏名失败: ${errorText(error)} (gameid=${gid})`)
    }
    // 不缓存 fallback，让下次还能重试
    return fallback
  }

  /** 返回 [中文名, 英文名]，如无则 fallbackName 或“未知游戏”。结果会写入游戏名缓存。 */
  async getGameNames(
    gameid: unknown,
    fallbackName?: string | null,
    signal?: AbortSignal,
  ): Promise<[string, string]> {
    const fallback = pyTruthy(fallbackName) ? pyStr(fallbackName) : UNKNOWN_GAME_NAME
    if (isEmptyGameId(gameid)) return [fallback, fallback]
    const gid = pyStr(gameid)
    const cached = this.gameNameCache.get(gid)
    if (cached !== undefined) return Array.isArray(cached) ? [cached[0], cached[1]] : [cached, cached]
    let nameZh = fallback
    let nameEn = fallback
    try {
      const zh = await this.fetchStoreName(gid, 'schinese', signal)
      nameZh = pyTruthy(zh) ? (zh as string) : nameZh
      const en = await this.fetchStoreName(gid, 'en', signal)
      nameEn = pyTruthy(en) ? (en as string) : nameEn
    } catch (error) {
      rethrowIfAborted(error, signal)
      this.logger.warn(`获取游戏名失败: ${errorText(error)} (gameid=${gid})`)
    }
    const pair: [string, string] = [nameZh, nameEn]
    this.gameNameCache.set(gid, pair)
    return pair
  }

  /** 通过 Steam Web API 获取当前游戏在线人数；取不到返回 null。 */
  async getGameOnlineCount(gameid: unknown, signal?: AbortSignal): Promise<number | null> {
    if (!pyTruthy(gameid)) return null
    const url = this.apiUrl('/ISteamUserStats/GetNumberOfCurrentPlayers/v1/', { appid: pyStr(gameid) })
    try {
      const response = await this.transport.request<string>(
        { url, timeoutMs: TIMEOUT_NAME_MS, responseType: 'text' },
        signal,
      )
      if (response.status === 200) {
        const data: unknown = JSON.parse(response.data)
        return (pyGet(pyGet(data, 'response', {}), 'player_count') ?? null) as number | null
      }
    } catch (error) {
      rethrowIfAborted(error, signal)
      this.logger.warn(`获取在线人数失败: ${errorText(error)} (gameid=${pyStr(gameid)})`)
    }
    return null
  }
}

/** 把 GetPlayerSummaries 的单个玩家条目整理成状态快照，字段与原实现的 7 个键一致。 */
function toPlayerStatus(player: unknown): PlayerSnapshot {
  return {
    name: field(player, 'personaname') as string | null,
    gameid: field(player, 'gameid') as string | null,
    lastlogoff: field(player, 'lastlogoff') as number | null,
    gameextrainfo: field(player, 'gameextrainfo') as string | null,
    // `player.get('personastate', 0)`：键缺失时为 0，显式的 null 仍是 null。
    personastate: (pyGet(player, 'personastate', 0) ?? null) as number | null,
    avatarfull: field(player, 'avatarfull') as string | null,
    avatar: field(player, 'avatar') as string | null,
  }
}
