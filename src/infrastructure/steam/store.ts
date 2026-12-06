/**
 * Steam 商店客户端：评价摘要、游戏详情（主区锁区时回退港 / 台 / 日 / 美）与地区价格。
 *
 * 对应原插件 src/infrastructure/clients/steam.py 里与商店相关的部分：模块级常量与工具函数
 * （STEAM_STORE_COOKIES、STEAM_STORE_HEADERS、REVIEW_SCORE_LABELS、_review_label_from_percent、
 * continue_store_region_fallback、_region_attempt_timeout、classify_steam_store_error），以及
 * SteamClientMixin 的 _review_summary / _review_languages / _as_int / _review_label / fetch_game_reviews_both /
 * _request_appdetails / _appdetails_item / fetch_game_details / fetch_region_price。
 * Web API（玩家摘要、游戏库、ID 解析、游戏名）在 client.ts，胶囊封面在 covers.ts。
 *
 * 与原实现的差别：
 * - 连接池与代理 / TLS 配置（steam_store_client_kwargs、_get_steam_store_client、initialize_*、close_*）不再存在：
 *   所有请求走注入的 HttpTransport，年龄墙 Cookie 与浏览器头随每个请求发出。
 * - 原实现把 `timeout=None` 显式传给 httpx，httpx 据此**关闭**超时，没有 deadline 的 appdetails 请求会一直等；
 *   这里回退到客户端默认的 15 秒超时。
 * - deadline 用单调时钟的毫秒数表示（Clock.monotonicMs()），对应 Python 的 loop.time() 秒数。
 * - 新增可选的 AbortSignal，中止时一律以 AbortError 拒绝，不进入错误分类。
 */
import type { Clock } from '../../application/ports/clock.js'
import { pyInt, pyIsAsciiDigit, pyIsDigit, pyRound, pyStr, pyStrOrEmpty, pyTruthy } from '../../domain/pyCompat.js'
import { isRecord, pyGet } from '../../domain/pyObject.js'
import { pyTypeName } from '../../domain/pyRepr.js'
import { storeRegionCandidates } from '../../domain/price/price.js'
import { DEFAULT_STEAM_API_BASE, DEFAULT_STEAM_STORE_BASE, normalizeBaseUrl } from './client.js'
import {
  errorText,
  HttpStatusError,
  parseJson,
  ProviderError,
  raiseForStatus,
  rethrowIfAborted,
  withCause,
} from '../clients/errors.js'
import { withQuery } from '../clients/url.js'
import { HttpError } from '../http/client.js'
import type { HttpTransport } from '../http/client.js'
import type { Logger } from '../logging/logger.js'

/** 成人内容 / 年龄墙：无 Cookie 时 appdetails 常返回 success=false。 */
export const STEAM_STORE_COOKIES: Readonly<Record<string, string>> = Object.freeze({
  birthtime: '0',
  lastagecheckage: '1-0-1970',
  mature_content: '1',
  wants_mature_content: '1',
})

export const STEAM_STORE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
})

/** 商店接口每个请求都带的头：对应 httpx 客户端级的 cookies + headers。 */
const STEAM_REQUEST_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  ...STEAM_STORE_HEADERS,
  Cookie: Object.entries(STEAM_STORE_COOKIES)
    .map(([name, value]) => `${name}=${value}`)
    .join('; '),
})

/**
 * 商店接口共用的年龄墙 Cookie 与浏览器头。原实现的 steam_store_client_kwargs(proxy) 还负责代理与 TLS，
 * 那部分已由 HttpClient 承担；ITAD 客户端的 Steam 搜索请求也从这里取头。
 *
 * @param extra 追加或覆盖的头（例如搜索页请求要改 Accept）。
 */
export function steamStoreRequestHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { ...STEAM_REQUEST_HEADERS, ...extra }
}

/** Steam EUserReviewScore（GetAppReviews 的 review_score 字段） */
export const REVIEW_SCORE_LABELS: Readonly<Record<number, string>> = Object.freeze({
  1: '差评如潮',
  2: '特别差评',
  3: '差评',
  4: '多半差评',
  5: '褒贬不一',
  6: '多半好评',
  7: '好评',
  8: '特别好评',
  9: '好评如潮',
})

/** review_score 缺失时的英文档位兜底 */
export const REVIEW_SCORE_DESC_LABELS: Readonly<Record<string, string>> = Object.freeze({
  'overwhelmingly negative': '差评如潮',
  'very negative': '特别差评',
  negative: '差评',
  'mostly negative': '多半差评',
  mixed: '褒贬不一',
  'mostly positive': '多半好评',
  positive: '好评',
  'very positive': '特别好评',
  'overwhelmingly positive': '好评如潮',
})

/** 单次商店请求的默认超时（毫秒），对应原实现的 `httpx.AsyncClient(timeout=15)`。 */
export const DEFAULT_STORE_TIMEOUT_MS = 15_000

/** 好评率兜底分档：仅在 review_score 与 review_score_desc 都缺失时使用。 */
export function reviewLabelFromPercent(percent: number | null): string {
  // Python 里 None 与数值比较会抛 TypeError，这里照搬，不让 JS 悄悄把 null 当成 0。
  if (percent === null || percent === undefined) {
    throw new TypeError("'>=' not supported between instances of 'NoneType' and 'int'")
  }
  if (percent >= 95) return '好评如潮'
  if (percent >= 80) return '特别好评'
  if (percent >= 70) return '多半好评'
  if (percent >= 40) return '褒贬不一'
  if (percent >= 20) return '多半差评'
  return '差评'
}

/** 锁区、无商品和可重试的网络失败继续换区；协议或鉴权错误不再消耗预算。 */
export function continueStoreRegionFallback(error: ProviderError): boolean {
  return ['REGION_LOCKED', 'NOT_FOUND', 'TIMEOUT', 'UPSTREAM_ERROR'].includes(error.code)
}

/** 区域回退预算已用尽，对应原实现抛出的 TimeoutError（asyncio.TimeoutError）。 */
class RegionBudgetExhausted extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TimeoutError'
  }
}

/**
 * 单次回退不能用满客户端默认超时，否则五个区会吃光查询预算。
 * 返回本次请求可用的毫秒数；没有 deadline 时为 null，预算已用尽时抛错。
 */
export function regionAttemptTimeout(deadline: number | null | undefined, clock: Clock): number | null {
  if (deadline === null || deadline === undefined) return null
  const remaining = deadline - clock.monotonicMs()
  if (remaining <= 0) throw new RegionBudgetExhausted('Steam 商店区域回退预算已用尽')
  return remaining
}

/** 把 Steam 商店请求异常分成可诊断状态，不包含锁区或无商品。 */
export function classifySteamStoreError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error
  // httpx.TimeoutException
  if (error instanceof HttpError && error.kind === 'timeout') {
    return new ProviderError('TIMEOUT', 'Steam 商店请求超时', { retryable: true })
  }
  if (error instanceof HttpStatusError) {
    const status = error.status
    if (status === 429) {
      return new ProviderError('RATE_LIMITED', 'Steam 商店请求受限', { statusCode: status, retryable: true })
    }
    if (status === 401 || status === 403) return new ProviderError('AUTH_ERROR', 'Steam 商店拒绝访问', { statusCode: status })
    if (status === 404) return new ProviderError('NOT_FOUND', 'Steam 商店未找到商品', { statusCode: status })
    return new ProviderError('UPSTREAM_ERROR', 'Steam 商店上游失败', {
      statusCode: status,
      retryable: status >= 500,
    })
  }
  // (json.JSONDecodeError, ValueError)：这里只可能来自 JSON 解析
  if (error instanceof SyntaxError || (error instanceof HttpError && error.kind === 'invalid-json')) {
    return new ProviderError('INVALID_RESPONSE', 'Steam 商店响应无法解析')
  }
  // httpx.RequestError：连接、读写、代理、解码、重定向等传输层错误
  if (error instanceof HttpError) return new ProviderError('UPSTREAM_ERROR', 'Steam 商店网络失败', { retryable: true })
  return new ProviderError('UPSTREAM_ERROR', 'Steam 商店请求失败', { retryable: true })
}

export interface SteamStoreClientOptions {
  transport: HttpTransport
  clock: Clock
  logger: Logger
  /** Steam Web API 根地址：评价接口走 Web API 域，默认官方。 */
  apiBaseUrl?: string | null
  /** Steam 商店根地址：appdetails 走这里，默认官方。 */
  storeBaseUrl?: string | null
  /** 单次请求的默认超时（毫秒），对应 httpx.AsyncClient(timeout=15)。 */
  timeoutMs?: number
}

/** 评价摘要：text 为中文档位，total 为评价总数；percent 在“暂无评价”时为 null。 */
export interface ReviewSummary {
  text: string
  percent: number | null
  total: number
}

/** 「全部语言」与「简体中文」两份评价摘要，任一侧失败时该侧为 null。 */
export interface GameReviews {
  all: ReviewSummary | null
  schinese: ReviewSummary | null
}

/** 某个区 / 语言的一次失败原因。 */
export interface StoreAttemptError {
  region: string
  language?: string
  code: string
}

/** appdetails 的 data（Steam 原样返回）加上客户端附加的 _store_* 元信息。 */
export interface StoreAppDetails extends Record<string, unknown> {
  _store_region: string
  _store_language: string
  _requested_region: string
  _store_fallback: boolean
  _store_status: 'SUCCESS' | 'REGION_LOCKED'
  _store_errors: StoreAttemptError[]
}

/** 指定国家区的 Steam 商店价格；region 为实际命中的区。 */
export interface StoreRegionPrice {
  currency: unknown
  current_price: number
  current_regular: number
  cut: unknown
  region: string
  requested_region: string
  is_fallback: boolean
  status: 'SUCCESS' | 'REGION_LOCKED'
  errors: Array<{ region: string; code: string }>
}

/** Python 的真除法 `value / divisor`：操作数必须是数值（bool 算 0 / 1），否则与 Python 一样抛 TypeError。 */
function divideBy(value: unknown, divisor: number): number {
  if (typeof value === 'number') return value / divisor
  if (typeof value === 'boolean') return (value ? 1 : 0) / divisor
  throw new TypeError(`unsupported operand type(s) for /: '${pyTypeName(value)}' and 'int'`)
}

export class SteamStoreClient {
  private readonly transport: HttpTransport
  private readonly clock: Clock
  private readonly logger: Logger
  private readonly apiBaseUrl: string
  private readonly storeBaseUrl: string
  private readonly timeoutMs: number
  /** 最近一次商店请求失败的诊断（对应原实现的 self.last_store_error）。 */
  private storeError: ProviderError | null = null

  constructor(options: SteamStoreClientOptions) {
    this.transport = options.transport
    this.clock = options.clock
    this.logger = options.logger
    this.apiBaseUrl = normalizeBaseUrl(options.apiBaseUrl, DEFAULT_STEAM_API_BASE)
    this.storeBaseUrl = normalizeBaseUrl(options.storeBaseUrl, DEFAULT_STEAM_STORE_BASE)
    this.timeoutMs = options.timeoutMs ?? DEFAULT_STORE_TIMEOUT_MS
  }

  /** 最近一次商店请求失败的原因；成功或取不到数据时被清空。 */
  get lastStoreError(): ProviderError | null {
    return this.storeError
  }

  private rememberStoreError(error: ProviderError): ProviderError {
    this.storeError = error
    return error
  }

  private clearStoreError(): void {
    this.storeError = null
  }

  /**
   * 获取 Steam 评价摘要（IUserReviewsService/GetAppReviews v1）。
   * language 传 null 表示所有语言，否则为指定语言。返回 null 表示取不到评价数据。
   *
   * 旧接口 store.steampowered.com/appreviews/<appid>?json=1 已被 Steam 标记废弃，
   * 现在一律 302 跳转到商店首页（跟随重定向只会拿到 HTML），故改用 Web API。
   */
  async reviewSummary(appid: unknown, language: unknown = 'all', signal?: AbortSignal): Promise<ReviewSummary | null> {
    const gid = pyStr(appid).trim()
    // str.isdigit() 的接受域比 int() 宽（如 "²" 通过 isdigit 但 int() 抛错），
    // 这里统一按 ASCII 数字收口，避免非法 appid 把异常漏到 gather 之外。
    if (!pyIsAsciiDigit(gid)) return null
    // 该接口只接受 GET（POST 返回 405）；num_per_page 必须为 1，
    // 传 0 会把整页评价正文一并带回来。
    const inputJson = JSON.stringify({
      appid: Number(gid),
      languages: SteamStoreClient.reviewLanguages(language),
      review_type: 0,
      num_per_page: 1,
    })
    try {
      const response = await this.transport.request<string>(
        {
          url: withQuery(`${this.apiBaseUrl}/IUserReviewsService/GetAppReviews/v1/`, { input_json: inputJson }),
          headers: steamStoreRequestHeaders(),
          timeoutMs: this.timeoutMs,
          responseType: 'text',
        },
        signal,
      )
      raiseForStatus(response)
      const body = parseJson(response.data)
      const root = isRecord(body) ? body.response : null
      const summary = isRecord(root) ? root.query_summary : null
      if (!isRecord(summary)) {
        // 下架 / 非法 appid 返回 HTTP 200 + {"response":{}}：确实取不到评价数据，
        // 返回 null 让卡片整体降级，而不是画两行「暂无评价」占位。
        this.clearStoreError()
        return null
      }
      const total = SteamStoreClient.asInt(pyGet(summary, 'total_reviews'))
      const positive = SteamStoreClient.asInt(pyGet(summary, 'total_positive'))
      if (total <= 0) {
        // 正常返回但总数为 0：这是「确实没有评价」，与取不到数据区分开
        this.clearStoreError()
        return { text: '暂无评价', percent: null, total: 0 }
      }
      const percent = pyRound((positive * 100) / total)
      this.clearStoreError()
      return { text: SteamStoreClient.reviewLabel(summary, percent), percent, total }
    } catch (error) {
      rethrowIfAborted(error, signal)
      const providerError = this.rememberStoreError(classifySteamStoreError(error))
      this.logger.warn(
        `获取 Steam 评价摘要失败 [${providerError.code}]: ${errorText(error)} (appid=${gid}, language=${pyStr(language)})`,
      )
      return null
    }
  }

  /** 旧 language 参数 → GetAppReviews 的 languages 数组。 */
  static reviewLanguages(language: unknown): string[] {
    const value = pyStr(pyTruthy(language) ? language : 'all').trim()
    return [value || 'all']
  }

  /** `int(value or 0)`，失败得 0。 */
  static asInt(value: unknown): number {
    return pyInt(pyTruthy(value) ? value : 0) ?? 0
  }

  /** 优先取 Steam 官方评分档位（加权口径，与商店页文案一致），缺失时回落好评率阈值。 */
  static reviewLabel(summary: Record<string, unknown>, percent: number | null): string {
    const score = SteamStoreClient.asInt(pyGet(summary, 'review_score'))
    const label = Object.hasOwn(REVIEW_SCORE_LABELS, score) ? REVIEW_SCORE_LABELS[score] : undefined
    if (label) return label
    const desc = pyStrOrEmpty(pyGet(summary, 'review_score_desc')).trim().toLowerCase()
    const descLabel = Object.hasOwn(REVIEW_SCORE_DESC_LABELS, desc) ? REVIEW_SCORE_DESC_LABELS[desc] : undefined
    if (descLabel) return descLabel
    return reviewLabelFromPercent(percent)
  }

  /**
   * 同时获取「全部语言」与「简体中文」两份评价摘要，供卡片并列显示。
   * 单侧异常只丢该侧结果，不影响另一侧已取到的摘要。
   */
  async fetchGameReviewsBoth(appid: unknown, signal?: AbortSignal): Promise<GameReviews> {
    const [all, schinese] = await Promise.allSettled([
      this.reviewSummary(appid, null, signal),
      this.reviewSummary(appid, 'schinese', signal),
    ])
    const allReview = all.status === 'fulfilled' ? all.value : null
    const zhReview = schinese.status === 'fulfilled' ? schinese.value : null
    if (all.status === 'rejected') {
      rethrowIfAborted(all.reason, signal)
      this.logger.warn(`获取 Steam 全语言评价失败 (appid=${pyStr(appid)}): ${errorText(all.reason)}`)
    }
    if (schinese.status === 'rejected') {
      rethrowIfAborted(schinese.reason, signal)
      this.logger.warn(`获取 Steam 中文评价失败 (appid=${pyStr(appid)}): ${errorText(schinese.reason)}`)
    }
    return { all: allReview, schinese: zhReview }
  }

  /**
   * 请求 appdetails。锁区返回 REGION_LOCKED，响应里没有该商品返回 NOT_FOUND。
   * 网络、HTTP 和 JSON 错误抛出 ProviderError，供区域回退继续尝试。
   */
  private async requestAppdetails(
    gid: string,
    language: string | null,
    country: string | null,
    timeoutMs: number | null,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    // appids 必须放进 params。httpx 的 params 会整段替换 URL 查询串，
    // 写在 ?appids= 上会被 cc/l 覆盖，商店接口直接 400。
    const params: Record<string, string> = { appids: gid }
    if (pyTruthy(language)) params.l = pyStr(language)
    if (pyTruthy(country)) params.cc = pyStr(country).toLowerCase()
    let payload: unknown
    try {
      const response = await this.transport.request<string>(
        {
          url: withQuery(`${this.storeBaseUrl}/api/appdetails`, params),
          headers: steamStoreRequestHeaders(),
          timeoutMs: timeoutMs ?? this.timeoutMs,
          responseType: 'text',
        },
        signal,
      )
      raiseForStatus(response)
      payload = parseJson(response.data)
    } catch (error) {
      rethrowIfAborted(error, signal)
      throw withCause(classifySteamStoreError(error), error)
    }
    const item = SteamStoreClient.appdetailsItem(payload, gid)
    if (item === null) throw new ProviderError('NOT_FOUND', 'Steam 商店未找到商品')
    if (!pyTruthy(pyGet(item, 'success'))) throw new ProviderError('REGION_LOCKED', 'Steam 商店当前区域不可用')
    const data = pyGet(item, 'data')
    if (!isRecord(data)) throw new ProviderError('NOT_FOUND', 'Steam 商店未返回商品详情')
    return data
  }

  /**
   * 取出本次请求对应的商店详情。
   *
   * Steam 有时把响应挂在另一个商品 ID 上，同时在 data.steam_appid 保留请求的 AppID。
   * 只按请求键查找会把有价格的详情误判成未找到。
   */
  static appdetailsItem(payload: unknown, gid: string): Record<string, unknown> | null {
    if (!isRecord(payload) || Object.keys(payload).length === 0) return null
    const direct = payload[gid]
    if (isRecord(direct)) return direct
    const requested = gid
    // JS 对象把整数样式的键按数值排序，这里遍历顺序可能与 JSON 里的书写顺序不同；
    // appdetails 每次只请求一个 appid，响应至多一项，实际不受影响。
    for (const item of Object.values(payload)) {
      if (!isRecord(item)) continue
      const data = pyGet(item, 'data')
      if (isRecord(data) && pyStrOrEmpty(pyGet(data, 'steam_appid')) === requested) return item
    }
    const values = Object.values(payload)
    if (values.length === 1 && isRecord(values[0])) return values[0]
    return null
  }

  /** 获取 Steam 商店游戏详情。主区锁区时按港 / 台 / 日 / 美回退；简体失败再试英文。 */
  async fetchGameDetails(
    appid: unknown,
    language: string | null = 'schinese',
    country: string | null = 'CN',
    deadline: number | null = null,
    signal?: AbortSignal,
  ): Promise<StoreAppDetails | null> {
    const gid = pyStr(appid).trim()
    if (!pyIsDigit(gid)) return null
    const preferred = pyStr(pyTruthy(country) ? country : 'CN').trim().toUpperCase() || 'CN'
    const languages: string[] = []
    if (pyTruthy(language)) languages.push(language as string)
    if (language !== 'english' && language !== 'en') languages.push('english')
    const errors: StoreAttemptError[] = []
    this.clearStoreError()
    for (const lang of languages) {
      for (const cc of storeRegionCandidates(preferred)) {
        let attemptTimeoutMs: number | null
        try {
          attemptTimeoutMs = regionAttemptTimeout(deadline, this.clock)
        } catch {
          this.rememberStoreError(new ProviderError('TIMEOUT', 'Steam 商店区域回退预算已用尽', { retryable: true }))
          return null
        }
        let data: Record<string, unknown>
        try {
          data = await this.requestAppdetails(gid, lang, cc, attemptTimeoutMs, signal)
        } catch (error) {
          if (!(error instanceof ProviderError)) throw error
          errors.push({ region: cc, language: lang, code: error.code })
          this.rememberStoreError(error)
          this.logger.warn(
            `获取 Steam ${cc} 区详情失败 [${error.code}]: ${errorText(error)} (appid=${gid}, lang=${lang})`,
          )
          if (!continueStoreRegionFallback(error)) return null
          continue
        }
        const detail = data as StoreAppDetails
        detail._store_region = cc
        detail._store_language = lang
        detail._requested_region = preferred
        detail._store_fallback = cc !== preferred
        detail._store_status = cc !== preferred ? 'REGION_LOCKED' : 'SUCCESS'
        detail._store_errors = errors
        if (cc !== preferred) {
          this.logger.info(`Steam ${preferred} 区锁区或无详情，改用 ${cc} 区 (appid=${gid})`)
        }
        this.clearStoreError()
        return detail
      }
    }
    if (errors.length > 0) {
      this.logger.warn(`获取 Steam 游戏详情失败 [${errors[errors.length - 1]!.code}] (appid=${gid})`)
    } else {
      this.logger.info(`Steam 各区均无商店详情 (appid=${gid}, preferred=${preferred})`)
    }
    return null
  }

  /** 获取指定国家区 Steam 商店价格（含币种、折后价 / 原价 / 折扣）。主区锁区或无价时回退未锁区。 */
  async fetchRegionPrice(
    appid: unknown,
    country: string | null = 'CN',
    deadline: number | null = null,
    signal?: AbortSignal,
  ): Promise<StoreRegionPrice | null> {
    const gid = pyStr(appid).trim()
    if (!pyIsDigit(gid)) return null
    const preferred = pyStr(pyTruthy(country) ? country : 'CN').trim().toUpperCase() || 'CN'
    const errors: Array<{ region: string; code: string }> = []
    let sawProduct = false
    this.clearStoreError()
    for (const cc of storeRegionCandidates(preferred)) {
      let attemptTimeoutMs: number | null
      try {
        attemptTimeoutMs = regionAttemptTimeout(deadline, this.clock)
      } catch {
        this.rememberStoreError(new ProviderError('TIMEOUT', 'Steam 商店区域回退预算已用尽', { retryable: true }))
        return null
      }
      let data: Record<string, unknown>
      try {
        data = await this.requestAppdetails(gid, null, cc, attemptTimeoutMs, signal)
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error
        errors.push({ region: cc, code: error.code })
        this.rememberStoreError(error)
        this.logger.warn(`获取 Steam ${cc} 区价格失败 [${error.code}]: ${errorText(error)} (appid=${gid})`)
        if (!continueStoreRegionFallback(error)) return null
        continue
      }
      sawProduct = true
      const rawOverview = pyGet(data, 'price_overview')
      const priceOverview = pyTruthy(rawOverview) ? rawOverview : {}
      if (!pyTruthy(priceOverview)) {
        const noPrice = new ProviderError('NO_PRICE', 'Steam 商店当前区域无价格')
        errors.push({ region: cc, code: noPrice.code })
        this.rememberStoreError(noPrice)
        continue
      }
      if (cc !== preferred) {
        this.logger.info(`Steam ${preferred} 区无价格，改用 ${cc} 区 (appid=${gid})`)
      }
      this.clearStoreError()
      return {
        currency: pyGet(priceOverview, 'currency') ?? null,
        current_price: divideBy(pyGet(priceOverview, 'final', 0), 100),
        current_regular: divideBy(pyGet(priceOverview, 'initial', 0), 100),
        cut: pyGet(priceOverview, 'discount_percent', 0) ?? null,
        region: cc,
        requested_region: preferred,
        is_fallback: cc !== preferred,
        status: cc !== preferred ? 'REGION_LOCKED' : 'SUCCESS',
        errors,
      }
    }
    if (sawProduct && errors.some((item) => item.code === 'NO_PRICE')) {
      this.rememberStoreError(new ProviderError('NO_PRICE', 'Steam 商店各区均无价格'))
    }
    return null
  }
}
