/**
 * IsThereAnyDeal 客户端：游戏搜索、当前价格与历史最低价。
 *
 * 对应原插件的 src/infrastructure/clients/itad.py（ITADGame、ITADClient）。搜索先经 Steam 商店解析本地化名称，
 * 再用英文标题查 ITAD；HTML 搜索页是兜底。类上的静态方法保留了原名（见各方法注释），便于与原实现逐条对照。
 *
 * 与原实现的差别：
 * - 连接池（initialize_http_client / _request_client / close_http_client）不再存在：ITAD 与 Steam 商店的请求
 *   都走注入的同一个 HttpTransport，重定向由 followRedirects 打开。
 * - 有意偏离：原实现的 Steam 商店搜索、搜索页与英文标题请求写死 https://store.steampowered.com，
 *   这里改用可配置的 storeBaseUrl（默认仍是官方地址），让 steam_store_base 设置对搜索同样生效。
 * - 原实现把 `timeout=None` 显式传给 httpx，httpx 据此关闭超时（客户端上写的 timeout=20 实际从不生效）；
 *   这里回退到默认的 20 秒（Steam 商店搜索为 15 秒）。
 * - 新增可选的 AbortSignal，中止时一律以 AbortError 拒绝，不进入错误分类。
 *
 * 安全：API Key 只出现在请求参数里，客户端自己打的日志不含 URL 与请求参数（只记路径、错误码与异常类型名）。
 */
import { pyCasefold, pyFloat, pyIsDigit, pyRound, pyStr, pyStrOrEmpty, pyTruthy } from '../../domain/pyCompat.js'
import { isRecord, pyGet } from '../../domain/pyObject.js'
import { pyTypeName } from '../../domain/pyRepr.js'
import {
  errorText,
  errorTypeName,
  HttpStatusError,
  parseJson,
  ProviderError,
  raiseForStatus,
  rethrowIfAborted,
  withCause,
} from '../clients/errors.js'
import { withQuery, type QueryParams } from '../clients/url.js'
import { HttpError } from '../http/client.js'
import type { HttpTransport } from '../http/client.js'
import type { Logger } from '../logging/logger.js'
import { steamStoreRequestHeaders } from '../steam/store.js'
import { htmlUnescape } from './html.js'

/** ITAD API 请求的默认超时（毫秒），对应原实现的 `httpx.AsyncClient(timeout=20)`。 */
const DEFAULT_TIMEOUT_MS = 20_000
/** Steam 商店搜索类请求的超时（毫秒），对应原实现的 `httpx.AsyncClient(timeout=15)`。 */
const DEFAULT_STORE_TIMEOUT_MS = 15_000
/** 原实现写死的 Steam 商店地址；现在作为 storeBaseUrl 留空时的默认值。 */
const DEFAULT_STEAM_STORE_BASE = 'https://store.steampowered.com'

// ITAD API 请求的 Accept 头：对应 httpx 客户端默认发出去的值（星号斜杠星号）。
const API_HEADERS: Readonly<Record<string, string>> = Object.freeze({ Accept: '*/*' })

/** Steam 条目类型在排序里的优先级；不在表里的类型按 1（与 software 同级）。 */
const STEAM_TYPE_RANKS: Readonly<Record<string, number>> = Object.freeze({
  game: 0,
  app: 0,
  software: 1,
  dlc: 2,
  bundle: 3,
  music: 4,
  video: 5,
})

/** 单次请求可指定的超时；留空用客户端默认值。 */
export interface RequestOptions {
  timeoutMs?: number | null
}

export interface ItadClientOptions {
  transport: HttpTransport
  logger: Logger
  apiKey?: string | null
  baseUrl?: string | null
  storeBaseUrl?: string | null
  timeoutMs?: number
  storeTimeoutMs?: number
}

/** Steam 商店搜索命中的原始条目（storesearch API 或搜索页卡片）。 */
export type SteamItem = Record<string, unknown>

/** 搜索结果上挂的状态：status 为 SUCCESS / EMPTY 或 ProviderError 的 code。 */
export interface SearchState {
  games: ItadGame[]
  status: string
  provider: string
  retryable: boolean
  used_fallback: boolean
}

/** get_price_summary 的返回值；金额字段为 null 表示没有对应来源的价格。 */
export interface ItadPriceSummary {
  current: Record<string, unknown>
  current_price: number | null
  current_regular: number | null
  currency: unknown
  cut: unknown
  cdk_shop: unknown
  cdk_amount: number | null
  cdk_currency: unknown
  cdk_cut: unknown
  history_low: number | null
  history_low_currency: string | null
  lowest: number | null
  lowest_currency: string | null
  lowest_cut: null
  steam_low: number | null
  steam_low_currency: unknown
  steam_low_cut: unknown
  history: never[]
}

export class ItadGame {
  id: string
  title: string
  url: string
  slug: string
  image: string
  appid: string

  constructor(id: string, title: string, url = '', slug = '', image = '', appid = '') {
    this.id = id
    this.title = title
    this.url = url
    this.slug = slug
    this.image = image
    this.appid = appid
  }

  /** 真实 ITAD ID。steam:<appid> 只表示 Steam-only，不能进入价格接口。 */
  get itadId(): string {
    const gameId = pyStrOrEmpty(this.id)
    if (!gameId || gameId.startsWith('steam:')) return ''
    return gameId
  }
}

/**
 * Steam 用 Unicode 的 ™ / ®（U+2122 / U+00AE），ITAD 用 CP1252 的单字节 0x99 / 0x9C 等。
 * 归一化游戏名时先把它们对齐，消除两边的编码差异。
 */
const CP1252_TO_UNICODE: Readonly<Record<string, string>> = Object.freeze({
  '\x99': '™',
  '\x9c': 'œ',
  '\x91': '‘',
  '\x92': '’',
  '\x93': '“',
  '\x94': '”',
  '\x85': '…',
  '\x96': '–',
  '\x97': '—',
})
const CP1252_PATTERN = /[\x99\x9c\x91\x92\x93\x94\x85\x96\x97]/g

/** Python `str.isspace()` 的字符集合：re 的 `\s` 与 str.strip() 都按它判断，与 JS 的 \s 略有出入。 */
const PY_WHITESPACE = String.raw`[ \t\n\r\f\v\x1c-\x1f\x85\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]`
const PY_WHITESPACE_RUN = new RegExp(`${PY_WHITESPACE}+`, 'gu')

/** Python `str.strip()`。 */
function pyStrip(text: string): string {
  return text.replace(new RegExp(`^${PY_WHITESPACE}|${PY_WHITESPACE}$`, 'gu'), '')
}

// 搜索结果通常是指向 /app/<appid>/... 的卡片链接；不要依赖
// data-ds-appid 位于固定位置，也不要跨卡片寻找标题。
// `\d` 按 Python 的 str 语义取全部 Unicode 十进制数字；iu 两个标志下大小写匹配与 Python 的 IGNORECASE 一致。
const CARD_PATTERN = /<a\b(?=[^>]*\bhref=["'][^"']*\/app\/([\p{Nd}]+)(?:\/|["']))[^>]*>([\s\S]*?)<\/a>/giu
const CLASS_ATTRIBUTE = /\bclass=["']([^"']*)["']/iu
const TITLE_CLASS = new RegExp(`(?:^|${PY_WHITESPACE})title(?:${PY_WHITESPACE}|$)`, 'iu')
const IMAGE_SOURCE = /<img\b[^>]*\bsrc=["']([^"']+)["']/iu

interface HtmlElement {
  attrs: string
  body: string
}

/**
 * Python 的 element_pattern：`<tag attrs>body</tag>`，惰性 body 一直延伸到第一个同名结束标签。
 * 原正则靠反向引用 `(?P=tag)` 认结束标签，而 Python 在 IGNORECASE 下反向引用也不分大小写，JS 的不行，
 * 所以手工逐个扫描：在每个位置尝试开标签，再找其后第一个同名（不分大小写）的闭标签，语义与 re.finditer 一致。
 */
function* matchElements(html: string): Generator<HtmlElement> {
  const openTag = /<([a-z][a-z0-9]*)\b([^>]*)>/iyu
  const closeTag = /<\/([a-z][a-z0-9]*)>/giu
  let position = 0
  while (position < html.length) {
    openTag.lastIndex = position
    const open = openTag.exec(html)
    if (open === null) {
      position += 1
      continue
    }
    const tag = open[1]!.toLowerCase()
    const bodyStart = open.index + open[0].length
    closeTag.lastIndex = bodyStart
    let close = closeTag.exec(html)
    while (close !== null && close[1]!.toLowerCase() !== tag) close = closeTag.exec(html)
    if (close === null) {
      position += 1
      continue
    }
    position = bodyStart + close.index + close[0].length
    yield { attrs: open[2]!, body: html.slice(bodyStart, bodyStart + close.index) }
  }
}

/** Python `re.escape()`；这里只会传入字母数字串。 */
function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
}

/** 按元组逐项比较，对应 Python sort(key=…) 对元组的排序。 */
function compareTuples(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index]! - b[index]!
  }
  return 0
}

/**
 * 未加 try 的 `float(v)`。原实现在这里没有兜底：regular.amount 不是数值时 ValueError / TypeError 会直接穿出
 * get_price_summary，这里照搬，不让它悄悄变成别的值。
 */
function floatOrThrow(value: unknown): number {
  const result = pyFloat(value)
  if (result !== null) return result
  if (typeof value === 'string') throw new Error(`could not convert string to float: '${value}'`)
  throw new TypeError(`float() argument must be a string or a real number, not '${pyTypeName(value)}'`)
}

export class ItadClient {
  static readonly BASE_URL = 'https://api.isthereanydeal.com'

  private readonly transport: HttpTransport
  private readonly logger: Logger
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly storeBaseUrl: string
  private readonly timeoutMs: number
  private readonly storeTimeoutMs: number

  constructor(options: ItadClientOptions) {
    this.transport = options.transport
    this.logger = options.logger
    this.apiKey = pyStrOrEmpty(options.apiKey).trim()
    this.baseUrl = (pyTruthy(options.baseUrl) ? pyStr(options.baseUrl) : ItadClient.BASE_URL).replace(/\/+$/, '')
    this.storeBaseUrl = (pyTruthy(options.storeBaseUrl) ? pyStr(options.storeBaseUrl) : DEFAULT_STEAM_STORE_BASE).replace(
      /\/+$/,
      '',
    )
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.storeTimeoutMs = options.storeTimeoutMs ?? DEFAULT_STORE_TIMEOUT_MS
  }

  /** 把异常分成可安全传递到应用层的错误（原 _provider_error）。 */
  static providerError(error: unknown, path: string): ProviderError {
    // httpx.TimeoutException
    if (error instanceof HttpError && error.kind === 'timeout') {
      return new ProviderError('TIMEOUT', `ITAD 请求超时: ${path}`, { retryable: true })
    }
    if (error instanceof HttpStatusError) {
      const status = error.status
      if (status === 401 || status === 403) {
        return new ProviderError('AUTH_ERROR', `ITAD 鉴权失败: ${path}`, { statusCode: status })
      }
      if (status === 429) {
        return new ProviderError('RATE_LIMITED', `ITAD 请求受限: ${path}`, { statusCode: status, retryable: true })
      }
      return new ProviderError('UPSTREAM_ERROR', `ITAD 上游失败: ${path}`, { statusCode: status, retryable: status >= 500 })
    }
    // ValueError（response.json() 解析失败）
    if (error instanceof SyntaxError || (error instanceof HttpError && error.kind === 'invalid-json')) {
      return new ProviderError('INVALID_RESPONSE', `ITAD 响应解析失败: ${path}`)
    }
    return new ProviderError('UPSTREAM_ERROR', `ITAD 请求失败: ${path}`, { retryable: true })
  }

  /** ITAD API 的 GET：raise_for_status 后解析 JSON。 */
  private async getJson(url: string, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const response = await this.transport.request<string>(
      { url, headers: API_HEADERS, timeoutMs, followRedirects: true, responseType: 'text' },
      signal,
    )
    raiseForStatus(response)
    return parseJson(response.data)
  }

  /** Steam 商店的 GET：带年龄墙 Cookie 与浏览器头、跟随重定向，对应 itad.py 里临时新建的 httpx 客户端。 */
  private async getStoreJson(url: string, extraHeaders: Record<string, string>, signal?: AbortSignal): Promise<unknown> {
    const response = await this.transport.request<string>(
      {
        url,
        headers: steamStoreRequestHeaders(extraHeaders),
        timeoutMs: this.storeTimeoutMs,
        followRedirects: true,
        responseType: 'text',
      },
      signal,
    )
    raiseForStatus(response)
    return parseJson(response.data)
  }

  /** GET `{baseUrl}{path}`，params 末尾追加 key；未配置 API Key 时不发请求。 */
  async get(path: string, params: QueryParams, options: RequestOptions = {}, signal?: AbortSignal): Promise<unknown> {
    if (!this.apiKey) {
      this.logger.warn(`ITAD 未配置 API Key，跳过请求 ${path}`)
      throw new ProviderError('NOT_CONFIGURED', `ITAD 未配置 API Key: ${path}`)
    }
    const url = withQuery(`${this.baseUrl}${path}`, { ...params, key: this.apiKey })
    try {
      return await this.getJson(url, options.timeoutMs ?? this.timeoutMs, signal)
    } catch (error) {
      rethrowIfAborted(error, signal)
      const providerError = withCause(ItadClient.providerError(error, path), error)
      this.logger.warn(`ITAD 请求失败 ${path} [${providerError.code}]: ${errorTypeName(error)}`)
      throw providerError
    }
  }

  /** POST `{baseUrl}{path}`，JSON 正文，查询串里带 params 与 key。 */
  async post(
    path: string,
    body: unknown,
    params: QueryParams,
    options: RequestOptions = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!this.apiKey) {
      this.logger.warn(`ITAD 未配置 API Key，跳过请求 ${path}`)
      throw new ProviderError('NOT_CONFIGURED', `ITAD 未配置 API Key: ${path}`)
    }
    const url = withQuery(`${this.baseUrl}${path}`, { ...params, key: this.apiKey })
    try {
      const response = await this.transport.request<string>(
        {
          url,
          method: 'POST',
          headers: { Accept: '*/*', 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          timeoutMs: options.timeoutMs ?? this.timeoutMs,
          followRedirects: true,
          responseType: 'text',
        },
        signal,
      )
      raiseForStatus(response)
      return parseJson(response.data)
    } catch (error) {
      rethrowIfAborted(error, signal)
      const providerError = withCause(ItadClient.providerError(error, path), error)
      this.logger.warn(`ITAD 请求失败 ${path} [${providerError.code}]: ${errorTypeName(error)}`)
      throw providerError
    }
  }

  /** 解析 ITAD 搜索接口的条目（原 _parse_search_payload）。 */
  static parseSearchPayload(payload: unknown, limit = 6): ItadGame[] {
    if (!Array.isArray(payload)) return []
    const result: ItadGame[] = []
    for (const item of payload.slice(0, limit)) {
      if (!isRecord(item)) continue
      const rawId = pyGet(item, 'id')
      const gameId = pyStrOrEmpty(pyTruthy(rawId) ? rawId : pyGet(item, 'gameId'))
      const rawTitle = pyGet(item, 'title')
      const rawName = pyGet(item, 'name')
      const title: unknown = pyTruthy(rawTitle) ? rawTitle : pyTruthy(rawName) ? rawName : ''
      const rawAssets = pyGet(item, 'assets')
      const assets = isRecord(rawAssets) ? rawAssets : {}
      const boxart = pyGet(assets, 'boxart')
      const banner600 = pyGet(assets, 'banner600')
      const banner = pyGet(assets, 'banner')
      const image: unknown = pyTruthy(boxart) ? boxart : pyTruthy(banner600) ? banner600 : pyTruthy(banner) ? banner : ''
      if (gameId && pyTruthy(title)) {
        result.push(
          new ItadGame(
            gameId,
            pyStr(title),
            pyStrOrEmpty(pyGet(item, 'url', '')),
            pyStrOrEmpty(pyGet(item, 'slug', '')),
            pyStrOrEmpty(image),
          ),
        )
      }
    }
    return result
  }

  /** 只走 storesearch API，避免空结果时被 HTML 页的无关条目顶掉。返回 [条目, 状态]。 */
  async steamStoresearch(
    query: string,
    language = 'english',
    limit = 6,
    signal?: AbortSignal,
  ): Promise<[SteamItem[], string]> {
    try {
      // 有意偏离原实现：地址用可配置的 storeBaseUrl，而不是写死的 https://store.steampowered.com，
      // 这样 steam_store_base 设置对搜索同样生效。
      const payload = await this.getStoreJson(
        withQuery(`${this.storeBaseUrl}/api/storesearch/`, { term: query, l: language, cc: 'cn' }),
        {},
        signal,
      )
      const items = isRecord(payload) ? pyGet(payload, 'items', []) : []
      if (Array.isArray(items) && items.length > 0) return [items.slice(0, limit) as SteamItem[], 'SUCCESS']
      return [[], 'EMPTY']
    } catch (error) {
      rethrowIfAborted(error, signal)
      const providerError = ItadClient.providerError(error, '/api/storesearch')
      this.logger.warn(`Steam storesearch 失败 [${providerError.code}]: ${errorTypeName(error)}`)
      return [[], providerError.code]
    }
  }

  /** 商店搜索页兜底；国区成人内容经常被过滤，调用方需再做标题相关度校验。 */
  async steamSearchHtml(query: string, language = 'english', limit = 6, signal?: AbortSignal): Promise<SteamItem[]> {
    try {
      // 有意偏离原实现：地址用可配置的 storeBaseUrl（同 steamStoresearch）。
      const page = await this.getStoreJson(
        withQuery(`${this.storeBaseUrl}/search/results/`, { term: query, l: language, cc: 'cn', count: limit, json: 1 }),
        { Accept: 'application/json' },
        signal,
      )
      const html: unknown = isRecord(page) ? pyGet(page, 'results_html', '') : ''
      const results = ItadClient.parseSteamSearchHtml(html, limit)
      if (results.length > 0) return results

      const response = await this.transport.request<string>(
        {
          url: withQuery(`${this.storeBaseUrl}/search/`, { term: query, l: language, cc: 'cn' }),
          headers: steamStoreRequestHeaders({ Accept: 'text/html,application/xhtml+xml' }),
          timeoutMs: this.storeTimeoutMs,
          followRedirects: true,
          responseType: 'text',
        },
        signal,
      )
      raiseForStatus(response)
      return ItadClient.parseSteamSearchHtml(response.data, limit)
    } catch (error) {
      rethrowIfAborted(error, signal)
      this.logger.warn(`Steam 搜索页失败: ${errorText(error)}`)
      return []
    }
  }

  /** 解析 Steam 搜索结果卡片，兼容属性顺序和 class 扩展。 */
  static parseSteamSearchHtml(html: unknown, limit: number): SteamItem[] {
    if (typeof html !== 'string' || limit <= 0) return []

    const results: SteamItem[] = []
    const seen = new Set<string>()
    for (const card of html.matchAll(CARD_PATTERN)) {
      const appid = card[1]!
      if (seen.has(appid)) continue
      let titleBody: string | null = null
      for (const element of matchElements(card[2]!)) {
        const classMatch = CLASS_ATTRIBUTE.exec(element.attrs)
        if (classMatch && TITLE_CLASS.test(classMatch[1]!)) {
          titleBody = element.body
          break
        }
      }
      if (titleBody === null) continue
      const title = pyStrip(
        htmlUnescape(titleBody.replace(/<[^>]+>/g, ' ')).replace(PY_WHITESPACE_RUN, ' '),
      )
      if (!title) continue
      const item: SteamItem = { id: appid, name: title }
      const imageMatch = IMAGE_SOURCE.exec(card[2]!)
      if (imageMatch) item.tiny_image = htmlUnescape(imageMatch[1]!)
      results.push(item)
      seen.add(appid)
      if (results.length >= limit) break
    }
    return results
  }

  /** 只返回英文展示标题。ITAD 关联、去重和排序由 searchGames() 负责。 */
  async steamEnglishTitle(appid: string, signal?: AbortSignal): Promise<string> {
    try {
      // 有意偏离原实现：地址用可配置的 storeBaseUrl（同 steamStoresearch）。
      const payload = await this.getStoreJson(
        withQuery(`${this.storeBaseUrl}/api/appdetails/`, { appids: appid, l: 'english', cc: 'cn' }),
        {},
        signal,
      )
      // response.json().get(str(appid), {}).get("data", {})：任一层不是字典时 Python 抛 AttributeError，
      // 由下面的 catch 接住后返回空串；pyGet 在这里起同样的作用。
      const entry = pyGet(payload, pyStr(appid), {})
      const data = pyTruthy(pyGet(entry, 'success')) ? pyGet(entry, 'data', {}) : {}
      return pyStrOrEmpty(pyGet(data, 'name')).trim()
    } catch (error) {
      rethrowIfAborted(error, signal)
      this.logger.warn(`Steam 英文标题获取失败 appid=${appid}: ${errorText(error)}`)
      return ''
    }
  }

  /** 查询词的有效 token：长度不小于 2，或者本身是数字。 */
  static queryTokens(query: unknown): string[] {
    const tokens = pyCasefold(pyStrOrEmpty(query)).match(/[0-9a-zA-Z]+|[\u4e00-\u9fff]+/g) ?? []
    return tokens.filter((token) => token.length >= 2 || pyIsDigit(token))
  }

  /** 字母数字 token 必须作为独立单词出现；其余（中文）token 按子串匹配。 */
  static tokenInTitle(token: string, haystack: string): boolean {
    if (/^[0-9a-z]+$/.test(token)) {
      return new RegExp(`(?<![0-9a-z])${escapeRegExp(token)}(?![0-9a-z])`).test(haystack)
    }
    return haystack.includes(token)
  }

  /** 归一化游戏名，消除 Steam（Unicode U+2122/U+00AE）与 ITAD（CP1252 字节）对 ®/™ 等字符的编码差异。 */
  static normalizeTitle(value: unknown): string {
    if (!pyTruthy(value)) return ''
    const text = pyStr(value).replace(CP1252_PATTERN, (char) => CP1252_TO_UNICODE[char]!)
    return pyStrip(pyCasefold(text.normalize('NFKC')))
  }

  static containsCjk(text: unknown): boolean {
    for (const char of pyStrOrEmpty(text)) {
      if (char >= '\u4e00' && char <= '\u9fff') return true
    }
    return false
  }

  /** 标题需覆盖查询词中足够多的有效 token，避免 Steamy 糊到 steam。 */
  static titleMatchesQuery(title: unknown, query: unknown): boolean {
    const tokens = ItadClient.queryTokens(query)
    if (tokens.length === 0) return pyStrOrEmpty(title).trim() !== ''
    const haystack = pyCasefold(pyStrOrEmpty(title))
    if (!haystack) return false
    if (haystack === pyStrip(pyCasefold(pyStrOrEmpty(query)))) return true
    let matched = 0
    for (const token of tokens) {
      if (ItadClient.tokenInTitle(token, haystack)) matched += 1
    }
    if (tokens.length === 1) return matched === 1
    // (len(tokens) + 1) // 2：整数除法
    return matched >= Math.max(2, Math.floor((tokens.length + 1) / 2))
  }

  /** 中文商店名对不上英文查询词时，仍保留非 DLC 条目，留给英文标题再过滤。 */
  static keepLocalizedSteamItem(item: unknown, title: unknown, query: unknown): boolean {
    const itemType = pyStrOrEmpty(pyGet(item, 'type')).toLowerCase()
    if (['dlc', 'bundle', 'music', 'video'].includes(itemType)) return false
    return ItadClient.containsCjk(title) && !ItadClient.containsCjk(query)
  }

  static steamTypeRank(itemType: unknown): number {
    const key = pyStrOrEmpty(itemType).toLowerCase()
    return Object.hasOwn(STEAM_TYPE_RANKS, key) ? STEAM_TYPE_RANKS[key]! : 1
  }

  /** (是否精确等于查询词, 类型优先级, 原始下标) */
  static steamItemSortKey(item: unknown, query: unknown, index: number): number[] {
    const title = pyCasefold(pyStrOrEmpty(pyGet(item, 'name'))).trim()
    const queryFolded = pyCasefold(pyStrOrEmpty(query)).trim()
    const typeRank = ItadClient.steamTypeRank(pyGet(item, 'type'))
    const exact = title === queryFolded ? 0 : 1
    return [exact, typeRank, index]
  }

  /** (是否精确等于查询词, 标题比查询词多出的 token 数, 标题长度, 原始下标) */
  static gameSortKey(game: ItadGame, query: unknown, index: number): number[] {
    const title = pyCasefold(pyStrOrEmpty(game.title)).trim()
    const queryFolded = pyCasefold(pyStrOrEmpty(query)).trim()
    const exact = title === queryFolded ? 0 : 1
    const extra =
      exact === 0 ? 0 : Math.max(0, ItadClient.queryTokens(title).length - ItadClient.queryTokens(query).length)
    return [exact, extra, title.length, index]
  }

  /** 按标题与查询词的相关度过滤、去重并排序 Steam 搜索条目。 */
  filterSteamItems(items: unknown, query: unknown, limit: number, keepLocalized = false): SteamItem[] {
    const result: Array<[number, SteamItem]> = []
    const seen = new Set<string>()
    const list: unknown[] = Array.isArray(items) && pyTruthy(items) ? items : []
    for (let index = 0; index < list.length; index += 1) {
      const item = list[index]
      if (!isRecord(item)) continue
      const appid = pyStrOrEmpty(pyGet(item, 'id'))
      const title = pyStrOrEmpty(pyGet(item, 'name')).trim()
      if (!appid || seen.has(appid) || !title) continue
      if (
        !(
          ItadClient.titleMatchesQuery(title, query) ||
          (keepLocalized && ItadClient.keepLocalizedSteamItem(item, title, query))
        )
      ) {
        continue
      }
      seen.add(appid)
      result.push([index, item])
    }
    result.sort((a, b) =>
      compareTuples(ItadClient.steamItemSortKey(a[1], query, a[0]), ItadClient.steamItemSortKey(b[1], query, b[0])),
    )
    return result.slice(0, limit).map(([, item]) => item)
  }

  /** 优先 storesearch；HTML 页只在过滤后仍有相关标题时才采用。 */
  async lookupSteamItems(query: string, limit: number, signal?: AbortSignal): Promise<SteamItem[]> {
    const fetchLimit = Math.max(limit * 2, 10)
    const merged: SteamItem[] = []
    const seen = new Set<string>()
    for (const language of ['schinese', 'english']) {
      const [items] = await this.steamStoresearch(query, language, fetchLimit, signal)
      for (const item of this.filterSteamItems(items, query, fetchLimit, true)) {
        const appid = pyStrOrEmpty(pyGet(item, 'id'))
        if (!appid || seen.has(appid)) continue
        seen.add(appid)
        merged.push(item)
      }
    }
    if (merged.length > 0) {
      const ranked = merged.map((item, index) => [index, item] as const)
      ranked.sort((a, b) =>
        compareTuples(ItadClient.steamItemSortKey(a[1], query, a[0]), ItadClient.steamItemSortKey(b[1], query, b[0])),
      )
      return ranked.slice(0, limit).map(([, item]) => item)
    }
    for (const language of ['schinese', 'english']) {
      const items = this.filterSteamItems(await this.steamSearchHtml(query, language, fetchLimit, signal), query, limit)
      if (items.length > 0) return items
    }
    return []
  }

  /** 临时身份只表示 Steam-only，不能当作真实 ITAD ID。 */
  static steamOnlyId(appid: string): string {
    return `steam:${appid}`
  }

  /** 只接受归一化后完全相同的标题，避免模糊命中绑错 ITAD ID。 */
  static matchItadGame(steamTitle: unknown, candidates: readonly ItadGame[]): ItadGame | null {
    const normalizedTitle = ItadClient.normalizeTitle(steamTitle)
    if (!normalizedTitle) return null
    return (
      candidates.find(
        (candidate) =>
          candidate.id && !candidate.id.startsWith('steam:') && ItadClient.normalizeTitle(candidate.title) === normalizedTitle,
      ) ?? null
    )
  }

  /** 把 Steam appid（以及尚缺的缩略图）绑到 ITAD 游戏上。 */
  bindSteamAppid(game: ItadGame, appid: unknown, image: unknown = ''): ItadGame {
    game.appid = pyStrOrEmpty(appid)
    if (pyTruthy(image) && !game.image) game.image = pyStr(image)
    return game
  }

  deduplicateGames(games: readonly ItadGame[]): ItadGame[] {
    const result: ItadGame[] = []
    const seen = new Set<string>()
    for (const game of games) {
      const key = game.id || ItadClient.steamOnlyId(game.appid)
      if (!key || seen.has(key)) continue
      seen.add(key)
      result.push(game)
    }
    return result
  }

  /** 关联 Steam 候选和 ITAD 搜索结果；无精确映射时保留 steam:<appid>。 */
  async associateSteamItem(item: SteamItem, query: string, signal?: AbortSignal): Promise<ItadGame | null> {
    const appid = pyStrOrEmpty(pyGet(item, 'id'))
    if (!appid) return null
    const englishTitle = await this.steamEnglishTitle(appid, signal)
    const localTitle = pyStrOrEmpty(pyGet(item, 'name')).trim()
    const searchTitle = englishTitle || localTitle
    if (!searchTitle) return null
    if (
      !(
        ItadClient.titleMatchesQuery(englishTitle || searchTitle, query) ||
        ItadClient.titleMatchesQuery(localTitle, query) ||
        (!englishTitle && ItadClient.keepLocalizedSteamItem(item, localTitle, query))
      )
    ) {
      return null
    }
    let payload: unknown
    try {
      payload = await this.get('/games/search/v1', { title: searchTitle, results: 3 }, {}, signal)
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error
      this.logger.info(`ITAD 关联失败，保留 Steam-only 身份 [${error.code}]`)
      payload = []
    }
    const itadGames = ItadClient.parseSearchPayload(payload, 3)
    let game = ItadClient.matchItadGame(searchTitle, itadGames)
    if (game === null) game = new ItadGame(ItadClient.steamOnlyId(appid), searchTitle)
    game.title = englishTitle || game.title
    return this.bindSteamAppid(game, appid, pyGet(item, 'tiny_image', ''))
  }

  /** ITAD 直搜结果没有 appid 时，用英文标题到 Steam 搜索里把 appid 绑回来。 */
  async bindItadFallbackAppids(games: ItadGame[], signal?: AbortSignal): Promise<ItadGame[]> {
    for (const game of games) {
      if (game.appid) continue
      const candidates = this.filterSteamItems(
        await this.steamSearch(game.title, 'english', 3, signal),
        game.title,
        3,
      )
      if (candidates.length > 0) {
        this.bindSteamAppid(game, pyStrOrEmpty(pyGet(candidates[0], 'id')), pyGet(candidates[0], 'tiny_image', ''))
      }
    }
    return games
  }

  rankGames(games: readonly ItadGame[], query: string, limit: number): ItadGame[] {
    const ranked = this.deduplicateGames(games).map((game, index) => [index, game] as const)
    ranked.sort((a, b) => compareTuples(ItadClient.gameSortKey(a[1], query, a[0]), ItadClient.gameSortKey(b[1], query, b[0])))
    return ranked.slice(0, limit).map(([, game]) => game)
  }

  /** 搜索状态挂在现有返回值上，不新建 SearchResult。 */
  static searchState(games: readonly ItadGame[], status: string, provider: string, usedFallback = false): SearchState {
    return {
      games: [...games],
      status,
      provider,
      retryable: ['TIMEOUT', 'UPSTREAM_ERROR', 'INVALID_RESPONSE'].includes(status),
      used_fallback: usedFallback,
    }
  }

  /** 先通过 Steam 商店解析本地化名称，再用英文标题查询 ITAD。 */
  async searchGames(query: string, limit = 6, signal?: AbortSignal): Promise<SearchState> {
    const steamItems = await this.lookupSteamItems(query, Math.max(limit * 2, 10), signal)

    // Steam 中文索引可能暂时没有结果；保留 ITAD 直搜作为兜底，避免中文查询完全失败。
    if (steamItems.length === 0) {
      let payload: unknown
      try {
        payload = await this.get('/games/search/v1', { title: query, results: limit }, {}, signal)
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error
        return ItadClient.searchState([], error.code, 'itad', true)
      }
      const fallback = ItadClient.parseSearchPayload(payload, limit)
      const matched = fallback.filter((game) => ItadClient.titleMatchesQuery(game.title, query))
      await this.bindItadFallbackAppids(matched, signal)
      const ranked = this.rankGames(matched, query, limit)
      return ItadClient.searchState(ranked, ranked.length > 0 ? 'SUCCESS' : 'EMPTY', 'itad', true)
    }

    const associated: ItadGame[] = []
    for (const item of steamItems) {
      const game = await this.associateSteamItem(item, query, signal)
      if (game !== null) associated.push(game)
    }
    const ranked = this.rankGames(associated, query, limit)
    return ItadClient.searchState(ranked, ranked.length > 0 ? 'SUCCESS' : 'EMPTY', 'steam')
  }

  /** 按 Steam appid 直接查 ITAD 游戏（用于商店链接查询）。 */
  async lookupSteamAppid(appid: unknown, signal?: AbortSignal): Promise<ItadGame | null> {
    let payload: unknown
    try {
      payload = await this.get('/games/lookup/v1', { appid: pyStr(appid) }, {}, signal)
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error
      this.logger.info(`ITAD lookup 失败，调用方可走 Steam-only [${error.code}]`)
      return null
    }
    const game = isRecord(payload) ? pyGet(payload, 'game') : null
    if (isRecord(game) && pyTruthy(pyGet(game, 'id'))) {
      const itad = new ItadGame(pyStr(pyGet(game, 'id')), pyStrOrEmpty(pyGet(game, 'title')))
      itad.appid = pyStr(appid)
      itad.image = ''
      return itad
    }
    return null
  }

  /** 查询某游戏在某区的当前在售信息（prices/v3 的单条）；Steam-only 身份或查询失败时返回空对象。 */
  async getPrices(gameId: unknown, country = 'CN', options: RequestOptions = {}, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const id = pyStrOrEmpty(gameId)
    if (!id || id.startsWith('steam:')) {
      this.logger.warn(`拒绝把 Steam-only 身份当作 ITAD ID 查询价格: ${id}`)
      return {}
    }
    let payload: unknown
    try {
      payload = await this.post('/games/prices/v3', [id], { country }, options, signal)
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error
      this.logger.warn(`ITAD 价格查询失败 [${error.code}]`)
      return {}
    }
    if (Array.isArray(payload)) {
      for (const item of payload) {
        if (isRecord(item) && pyGet(item, 'id') === id) return item
      }
    }
    return {}
  }

  static priceAmount(priceObj: unknown): number | null {
    if (!isRecord(priceObj)) return null
    return pyFloat(pyGet(priceObj, 'amount'))
  }

  static isSteamShop(shop: unknown): boolean {
    if (!isRecord(shop)) return false
    if (pyGet(shop, 'id') === 61) return true
    return pyStrOrEmpty(pyGet(shop, 'name')).trim().toLowerCase() === 'steam'
  }

  /** 汇总当前价、Steam 史低、历史最低与第三方（CDK）最低价。 */
  async getPriceSummary(
    gameId: unknown,
    country = 'CN',
    options: RequestOptions = {},
    signal?: AbortSignal,
  ): Promise<ItadPriceSummary> {
    const current = await this.getPrices(gameId, country, options, signal)
    let currentPrice: number | null = null
    let currentRegular: number | null = null
    let currency: unknown = null
    let cut: unknown = null
    let cdkShop: unknown = null
    let cdkAmount: number | null = null
    let cdkCurrency: unknown = null
    let cdkCut: unknown = null
    let fallbackDeal: [number, number, unknown, unknown] | null = null
    let steamLow: number | null = null
    let steamLowCut: unknown = null
    // 原实现直接 `for deal in current.get("deals", [])`；deals 不是列表时这里按“没有 deal”处理。
    const deals = pyGet(current, 'deals', [])
    for (const deal of Array.isArray(deals) ? deals : []) {
      if (!isRecord(deal)) continue
      const rawPrice = pyGet(deal, 'price')
      const price = pyTruthy(rawPrice) ? rawPrice : {}
      const rawRegular = pyGet(deal, 'regular')
      const regular = pyTruthy(rawRegular) ? rawRegular : {}
      const amount = ItadClient.priceAmount(price)
      if (amount === null) continue
      const rawShop = pyGet(deal, 'shop')
      const shop = pyTruthy(rawShop) ? rawShop : {}
      if (fallbackDeal === null) {
        const rawAmount = pyGet(regular, 'amount')
        fallbackDeal = [
          amount,
          floatOrThrow(pyTruthy(rawAmount) ? rawAmount : amount),
          pyGet(price, 'currency'),
          pyGet(deal, 'cut'),
        ]
      }
      if (ItadClient.isSteamShop(shop)) {
        // 当前价 / 折扣只取 Steam 店铺当前在售价，避免把第三方折扣当成 Steam 折扣
        currentPrice = amount
        const rawRegularAmount = pyGet(regular, 'amount')
        currentRegular = floatOrThrow(pyTruthy(rawRegularAmount) ? rawRegularAmount : currentPrice)
        currency = pyGet(price, 'currency')
        cut = pyGet(deal, 'cut')
        // Steam 史低用 prices/v3 的 storeLow（全时段店铺最低）。
        // history/v2 默认只覆盖约 3 个月，近期无折扣时会把现价当成史低。
        const storeLow = ItadClient.priceAmount(pyGet(deal, 'storeLow'))
        if (storeLow !== null) {
          steamLow = storeLow
          const regularAmount = ItadClient.priceAmount(regular)
          if (regularAmount !== null && regularAmount !== 0 && regularAmount > 0) {
            steamLowCut = Math.trunc(pyRound((1 - storeLow / regularAmount) * 100))
          } else {
            steamLowCut = storeLow < amount ? pyGet(deal, 'cut') : 0
          }
        }
      } else if (cdkAmount === null || amount < cdkAmount) {
        cdkAmount = amount
        cdkShop = pyGet(shop, 'name')
        cdkCurrency = pyGet(price, 'currency')
        cdkCut = pyGet(deal, 'cut')
      }
    }
    if (currentPrice === null && fallbackDeal !== null) {
      [currentPrice, currentRegular, currency, cut] = fallbackDeal
    }
    let historyLow: number | null = null
    let historyLowCurrency: string | null = null
    const lowObj = pyGet(current, 'historyLow')
    if (isRecord(lowObj)) {
      const rawAll = pyGet(lowObj, 'all')
      const lowAll = pyTruthy(rawAll) ? rawAll : {}
      historyLow = ItadClient.priceAmount(lowAll)
      historyLowCurrency = pyStrOrEmpty(pyGet(lowAll, 'currency')).toUpperCase() || null
      if (!pyTruthy(currency)) currency = historyLowCurrency
    }
    return {
      current,
      current_price: currentPrice,
      current_regular: currentRegular,
      currency,
      cut,
      cdk_shop: cdkShop,
      cdk_amount: cdkAmount,
      cdk_currency: cdkCurrency,
      cdk_cut: cdkCut,
      history_low: historyLow,
      history_low_currency: historyLowCurrency,
      lowest: historyLow,
      lowest_currency: historyLowCurrency,
      lowest_cut: null,
      steam_low: steamLow,
      steam_low_currency: steamLow !== null ? currency : null,
      steam_low_cut: steamLowCut,
      history: [],
    }
  }

  /** storesearch 没结果或出错时，退到搜索页。 */
  async steamSearch(query: string, language = 'english', limit = 6, signal?: AbortSignal): Promise<SteamItem[]> {
    const [items, status] = await this.steamStoresearch(query, language, limit, signal)
    if (pyTruthy(items)) return items
    if (status !== 'SUCCESS' && status !== 'EMPTY') {
      this.logger.info(`Steam storesearch 状态为 ${status}，继续尝试 HTML 搜索`)
    }
    return this.steamSearchHtml(query, language, limit, signal)
  }
}
