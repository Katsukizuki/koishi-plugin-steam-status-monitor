/**
 * 价格 / 详情用例：搜索、ITAD 无价换区、预算控制与卡片 DTO。
 * 对应原插件 src/application/services/price_query.py。区回退与 DLC 过滤仍在客户端。
 */
import { pyStr, pyTruthy } from '../../domain/pyCompat.js'
import { CURRENCY_REGION, extractSteamAppid, isStoreRegionLocked, storeRegionCandidates, summaryToCurrency } from '../../domain/price/price.js'
import type { Config } from '../../config.js'
import { ItadGame, type ItadClient, type SearchState } from '../../infrastructure/itad/client.js'
import type { SteamStoreClient, StoreRegionPrice } from '../../infrastructure/steam/store.js'
import { InFlightRequests } from '../../infrastructure/cache/inflight.js'
import { PriceTTLCache } from '../../infrastructure/cache/priceCache.js'
import type { Clock } from '../ports/clock.js'
import type { Logger } from '../../infrastructure/logging/logger.js'
import { COUNTRY_LABEL } from '../../infrastructure/render/gameDetailShared.js'

export interface PriceQuerySettings {
  currency: string
  region: string
  compareRegion: string
}

export interface CurrentPrice {
  value: number | null
  regular: number | null
  currency: string
  cut: number
  source: string
  requestedRegion: string
  actualRegion: string
  isFallback: boolean
}

export interface HistoryLow {
  value: number | null
  currency: string
  cut: unknown
  source: string
}

export interface PriceCard {
  game: ItadGame | null
  summary: Record<string, unknown>
  regionPrices: Record<string, Record<string, unknown>>
  detail: Record<string, unknown> | null
  reviews: { all?: unknown; schinese?: unknown } | null
  historyLow: HistoryLow
  currentPrice: CurrentPrice
  cardData: Record<string, unknown>
  storeUrl: string
  storeMessage: string
  locked: boolean
}

export interface PriceQueryDeps {
  itad: Pick<ItadClient, 'lookupSteamAppid' | 'searchGames' | 'getPriceSummary'>
  store: Pick<SteamStoreClient, 'fetchRegionPrice' | 'fetchGameDetails' | 'fetchGameReviewsBoth'>
  config: () => Pick<Config, 'priceCurrency' | 'priceRegion' | 'priceCompareRegions'>
  clock: Clock
  logger: Logger
  translator?: (query: string) => Promise<string>
}

export function containsChinese(text: string): boolean {
  for (const char of text) if ('\u4e00' <= char && char <= '\u9fff') return true
  return false
}

function timeoutError(): Error {
  const error = new Error('操作超时')
  error.name = 'TimeoutError'
  return error
}

async function withTimeout<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(timeoutError()), Math.max(0, milliseconds))
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

export class PriceQueryService {
  private readonly deps: PriceQueryDeps
  private readonly cache = new PriceTTLCache()
  private readonly inflight = new InFlightRequests()

  totalBudgetSeconds = 20
  coreBudgetSeconds = 12
  regionAttemptSeconds = 4

  private readonly supportedCurrencies = new Set(Object.keys(CURRENCY_REGION))
  private readonly supportedRegions = new Set(['CN', 'US', 'JP', 'KR', 'RU', 'UA', 'TR', 'HK', 'TW', 'GB', 'DE', 'PL', 'BR', 'IN'])

  constructor(deps: PriceQueryDeps) {
    this.deps = deps
  }

  async close(): Promise<void> {
    await this.inflight.clear()
  }

  settings(): PriceQuerySettings {
    const config = this.deps.config()
    let currency = pyStr(config.priceCurrency || 'CNY').trim().toUpperCase() || 'CNY'
    if (!this.supportedCurrencies.has(currency)) {
      this.deps.logger.warn(`价格主货币 ${currency} 不受支持，回退 CNY`)
      currency = 'CNY'
    }
    let region = pyStr(config.priceRegion ?? '').trim().toUpperCase()
    if (!region) region = CURRENCY_REGION[currency] ?? 'CN'
    else if (!this.supportedRegions.has(region)) {
      const fallback = CURRENCY_REGION[currency] ?? 'CN'
      this.deps.logger.warn(`价格对比区1 ${region} 不受支持，回退 ${fallback}`)
      region = fallback
    }
    let compareRegion = pyStr(config.priceCompareRegions || 'NONE').split(',')[0]!.trim().toUpperCase() || 'NONE'
    if (compareRegion !== 'NONE' && !this.supportedRegions.has(compareRegion)) {
      this.deps.logger.warn(`价格对比区2 ${compareRegion} 不受支持，回退 NONE`)
      compareRegion = 'NONE'
    }
    return { currency, region, compareRegion }
  }

  static searchMessage(status: string): string {
    return (
      {
        EMPTY: '未找到匹配游戏。',
        NOT_CONFIGURED: 'ITAD 未配置，已无法查询完整价格。',
        TIMEOUT: '价格搜索超时，请稍后重试。',
        RATE_LIMITED: '价格搜索请求受限，请稍后重试。',
        AUTH_ERROR: 'ITAD 鉴权失败，请管理员检查配置。',
        UPSTREAM_ERROR: '价格搜索暂时不可用，请稍后重试。',
        INVALID_RESPONSE: '价格搜索返回异常，请稍后重试。',
      } as Record<string, string>
    )[status] ?? '未找到匹配游戏。'
  }

  async resolveGames(query: string): Promise<SearchState> {
    const text = pyStr(query ?? '').trim()
    if (!text) return { games: [], status: 'EMPTY', provider: '', retryable: false, used_fallback: false }
    const appid = extractSteamAppid(text)
    if (appid) {
      const game = await this.deps.itad.lookupSteamAppid(appid)
      if (game) return { games: [game], status: 'SUCCESS', provider: 'itad', retryable: false, used_fallback: false }
      return {
        games: [new ItadGame(`steam:${appid}`, '', '', '', '', appid)],
        status: 'SUCCESS',
        provider: 'steam',
        retryable: false,
        used_fallback: true,
      }
    }
    const result = await this.deps.itad.searchGames(text)
    if (result.games.length || result.status !== 'EMPTY' || !this.deps.translator || !containsChinese(text)) return result
    const translated = await this.deps.translator(text)
    if (!translated || translated === text || containsChinese(translated)) return result
    const retried = await this.deps.itad.searchGames(translated)
    return { ...retried, used_fallback: true }
  }

  async buildCard(game: ItadGame, options: { includeItad?: boolean; includeReviews?: boolean } = {}): Promise<PriceCard> {
    const includeItad = options.includeItad ?? true
    const started = this.deps.clock.monotonicMs() / 1000
    const coreTask = this.buildCoreCard(game, includeItad, started + this.coreBudgetSeconds)
    let card: PriceCard
    try {
      card = await withTimeout(coreTask, this.coreBudgetSeconds * 1000)
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        this.deps.logger.warn(`价格卡核心数据超时 (game=${game.id}, appid=${game.appid})`)
      }
      throw error
    }
    const includeReviews = options.includeReviews ?? true
    const remaining = this.totalBudgetSeconds - (this.deps.clock.monotonicMs() / 1000 - started)
    if (remaining <= 0) {
      this.deps.logger.info(`价格卡增强数据预算已用尽，返回核心结果 (game=${game.id})`)
      return card
    }
    const coreRegions = { ...card.regionPrices }
    try {
      await withTimeout(
        this.attachEnhancements(card, game, includeItad, includeReviews, this.deps.clock.monotonicMs() / 1000 + remaining),
        remaining * 1000,
      )
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error
      this.deps.logger.info(`价格卡增强数据超时，返回核心结果 (game=${game.id}, appid=${game.appid})`)
      card.reviews = null
      card.regionPrices = coreRegions
      card.cardData.review_all = {}
      card.cardData.review_schinese = {}
    }
    return card
  }

  static selectCurrentPrice(
    detail: Record<string, unknown> | null,
    summary: Record<string, unknown>,
    options: { requestedRegion?: string; regionPrices?: Record<string, Record<string, unknown>> } = {},
  ): CurrentPrice {
    const requested = pyStr(options.requestedRegion ?? '').toUpperCase()
    const primary = options.regionPrices?.[requested] ?? {}
    if (summary.current_price !== null && summary.current_price !== undefined) {
      const actual = pyStr(summary.region || requested).toUpperCase()
      return {
        value: Number(summary.current_price),
        regular: summary.current_regular === null || summary.current_regular === undefined ? null : Number(summary.current_regular),
        currency: pyStr(summary.currency || ''),
        cut: Number(summary.cut || 0),
        source: 'itad_steam',
        requestedRegion: requested,
        actualRegion: actual,
        isFallback: Boolean(requested && actual && actual !== requested),
      }
    }
    if (primary.current_price !== null && primary.current_price !== undefined) {
      return {
        value: Number(primary.current_price),
        regular: primary.current_regular === null || primary.current_regular === undefined ? null : Number(primary.current_regular),
        currency: pyStr(primary.currency || ''),
        cut: Number(primary.cut || 0),
        source: 'steam_store',
        requestedRegion: requested,
        actualRegion: requested,
        isFallback: false,
      }
    }
    const price = asRecord(detail?.price_overview)
    if (pyTruthy(price)) {
      const actual = pyStr(detail?._store_region || requested).toUpperCase()
      return {
        value: Number(price.final ?? 0) / 100,
        regular: Number(price.initial ?? 0) / 100,
        currency: pyStr(price.currency || ''),
        cut: Number(price.discount_percent || 0),
        source: 'steam_store',
        requestedRegion: requested,
        actualRegion: actual,
        isFallback: Boolean(detail?._store_fallback || (requested && actual !== requested)),
      }
    }
    return { value: null, regular: null, currency: '', cut: 0, source: 'none', requestedRegion: requested, actualRegion: '', isFallback: false }
  }

  static selectHistoryLow(summary: Record<string, unknown>): HistoryLow {
    if (summary.steam_low !== null && summary.steam_low !== undefined) {
      return {
        value: Number(summary.steam_low),
        currency: pyStr(summary.steam_low_currency || summary.currency || ''),
        cut: summary.steam_low_cut,
        source: 'itad_steam_store_low',
      }
    }
    const value = summary.history_low ?? summary.lowest ?? null
    return {
      value: value === null ? null : Number(value),
      currency: pyStr(summary.history_low_currency || summary.lowest_currency || summary.currency || ''),
      cut: null,
      source: value !== null ? 'itad_history' : 'none',
    }
  }

  private attemptTimeout(deadline: number | null): number {
    if (deadline === null) return this.regionAttemptSeconds
    const remaining = deadline - this.deps.clock.monotonicMs() / 1000
    if (remaining <= 0) throw timeoutError()
    return Math.min(this.regionAttemptSeconds, remaining)
  }

  private async fetchItadSummary(game: ItadGame, settings: PriceQuerySettings, deadline: number | null): Promise<Record<string, unknown>> {
    if (!game.itadId) return {}
    const cacheKey = `${game.itadId}:${settings.region}`
    const cached = this.cache.get('itad_summary', cacheKey)
    if (cached !== null) return { ...(cached as Record<string, unknown>) }
    const summary = await this.inflight.getOrCreate(`itad_summary:${cacheKey}`, async () =>
      (await this.deps.itad.getPriceSummary(game.itadId, settings.region, { timeoutMs: this.attemptTimeout(deadline) })) || {},
    )
    let result = { ...(summary as unknown as Record<string, unknown>) }
    if (result.current_price === null || result.current_price === undefined) {
      for (const fallbackRegion of storeRegionCandidates(settings.region).slice(1)) {
        const fallbackKey = `${game.itadId}:${fallbackRegion}`
        let fallbackSummary = this.cache.get('itad_summary', fallbackKey) as Record<string, unknown> | null
        if (fallbackSummary === null) {
          fallbackSummary = (await this.inflight.getOrCreate(`itad_summary:${fallbackKey}`, async () =>
            (await this.deps.itad.getPriceSummary(game.itadId, fallbackRegion, { timeoutMs: this.attemptTimeout(deadline) })) || {},
          )) as unknown as Record<string, unknown>
          if (pyTruthy(fallbackSummary)) this.cache.set('itad_summary', fallbackKey, fallbackSummary)
        }
        if (fallbackSummary.current_price !== null && fallbackSummary.current_price !== undefined) {
          this.deps.logger.info(`ITAD ${settings.region} 区无价格，改用 ${fallbackRegion} 区 (game=${game.itadId})`)
          result = { ...fallbackSummary, region: fallbackRegion, requested_region: settings.region, is_fallback: true, source: 'itad' }
          break
        }
      }
    }
    if (pyTruthy(result)) {
      result = {
        ...result,
        region: result.region ?? settings.region,
        requested_region: result.requested_region ?? settings.region,
        is_fallback: result.is_fallback ?? false,
        source: result.source ?? 'itad',
      }
      this.cache.set('itad_summary', cacheKey, result)
    }
    return summaryToCurrency(result, settings.currency)
  }

  private async fetchRegionPriceCached(appid: string, region: string, deadline: number | null): Promise<StoreRegionPrice | null> {
    const key = `${appid}:${region}`
    const cached = this.cache.get('region_price', key)
    if (cached !== null) return { ...(cached as StoreRegionPrice) }
    const result = await this.inflight.getOrCreate(`region_price:${key}`, async () => this.deps.store.fetchRegionPrice(appid, region, deadline))
    if (result) this.cache.set('region_price', key, result)
    return result
  }

  private async fetchStoreDetails(game: ItadGame, settings: PriceQuerySettings, deadline: number | null): Promise<Record<string, unknown> | null> {
    if (!game.appid) return null
    const key = `${game.appid}:${settings.region}:schinese`
    const cached = this.cache.get('store_detail', key)
    if (cached !== null) return { ...(cached as Record<string, unknown>) }
    const detail = await this.inflight.getOrCreate(`store_detail:${key}`, async () =>
      this.deps.store.fetchGameDetails(game.appid, 'schinese', settings.region, deadline),
    )
    if (detail) this.cache.set('store_detail', key, detail)
    return detail ? { ...detail } : null
  }

  private async fetchReviews(game: ItadGame, includeReviews: boolean): Promise<{ all?: unknown; schinese?: unknown } | null> {
    if (!includeReviews || !game.appid) return null
    try {
      return await this.deps.store.fetchGameReviewsBoth(game.appid)
    } catch (error) {
      this.deps.logger.warn(`Steam 评价获取失败，继续生成价格卡 (appid=${game.appid}): ${error}`)
      return null
    }
  }

  private async buildCoreCard(game: ItadGame, includeItad: boolean, deadline: number | null): Promise<PriceCard> {
    const settings = this.settings()
    const summary = includeItad ? await this.fetchItadSummary(game, settings, deadline) : {}
    const detail = await this.fetchStoreDetails(game, settings, deadline)
    const regionPrices: Record<string, Record<string, unknown>> = {}
    if (includeItad && game.appid) {
      const primary = await this.fetchRegionPriceCached(game.appid, settings.region, deadline)
      if (primary) {
        const actual = pyStr(primary.region || settings.region).toUpperCase()
        const priced = summaryToCurrency(primary as unknown as Record<string, unknown>, settings.currency) as Record<string, unknown>
        priced.requested_region = settings.region
        priced.actual_region = actual
        priced.is_fallback = Boolean(primary.is_fallback || actual !== settings.region)
        priced.source = 'steam_store'
        regionPrices[actual] = priced
      }
    }
    const storeAppid = pyStr(detail?.store_appid || game.appid)
    const storeUrl = storeAppid ? `https://store.steampowered.com/app/${storeAppid}/` : ''
    const actualStoreRegion = pyStr(detail?._store_region || '').toUpperCase()
    const locked = Boolean(storeUrl && isStoreRegionLocked(settings.region, actualStoreRegion, regionPrices))
    let storeMessage = storeUrl
    if (locked && storeUrl) {
      const regionLabel = COUNTRY_LABEL[settings.region] ?? settings.region
      const actualLabel = COUNTRY_LABEL[actualStoreRegion] ?? actualStoreRegion
      const fallbackNote = actualStoreRegion && actualStoreRegion !== settings.region ? `，价格来自${actualLabel}回退` : ''
      storeMessage = `${storeUrl}\n当前游戏锁${regionLabel}${fallbackNote}`
    }
    const cardData = detail ?? {
      name: game.title,
      header_image: game.image,
      short_description: includeItad ? '由 ITAD 提供当前价格与历史最低价信息。' : '',
      genres: [],
      developers: [],
      release_date: { date: '未知' },
      price_overview: {},
      review_all: {},
      review_schinese: {},
    }
    return {
      game,
      summary,
      regionPrices,
      detail,
      reviews: null,
      historyLow: PriceQueryService.selectHistoryLow(summary),
      currentPrice: PriceQueryService.selectCurrentPrice(detail, summary, { requestedRegion: settings.region, regionPrices }),
      cardData,
      storeUrl,
      storeMessage,
      locked,
    }
  }

  private async attachEnhancements(
    card: PriceCard,
    game: ItadGame,
    includeItad: boolean,
    includeReviews: boolean,
    deadline: number | null,
  ): Promise<void> {
    const settings = this.settings()
    const compareTask =
      includeItad && game.appid && settings.compareRegion !== 'NONE' && settings.compareRegion !== settings.region && !card.regionPrices[settings.compareRegion]
        ? this.fetchRegionPriceCached(game.appid, settings.compareRegion, deadline)
        : null
    const reviewTask = includeReviews ? this.fetchReviews(game, true) : null
    const [compare, reviews] = await Promise.all([compareTask, reviewTask])
    if (compare) {
      const actual = pyStr(compare.region || settings.compareRegion).toUpperCase()
      const priced = summaryToCurrency(compare as unknown as Record<string, unknown>, settings.currency) as Record<string, unknown>
      priced.requested_region = settings.compareRegion
      priced.actual_region = actual
      priced.is_fallback = Boolean(compare.is_fallback || actual !== settings.compareRegion)
      priced.source = 'steam_store'
      card.regionPrices[actual] = priced
    }
    if (reviewTask) {
      card.reviews = reviews
      card.cardData.review_all = asRecord(reviews?.all)
      card.cardData.review_schinese = asRecord(reviews?.schinese)
    }
  }

  async buildStoreCard(appid: string): Promise<PriceCard | null> {
    const id = pyStr(appid ?? '').trim()
    if (!/^\d+$/.test(id)) return null
    const game = new ItadGame('', '', '', '', '', id)
    const card = await this.buildCard(game, { includeItad: false, includeReviews: false })
    return card.detail ? card : null
  }
}
