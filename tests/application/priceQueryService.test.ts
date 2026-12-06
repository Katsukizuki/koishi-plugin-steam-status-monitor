import { afterEach, describe, expect, it, vi } from 'vitest'
import { PriceQueryService } from '../../src/application/price/priceQueryService.js'
import { PriceTTLCache } from '../../src/infrastructure/cache/priceCache.js'
import { PriceCandidateCache, PRICE_CANDIDATE_TTL_SECONDS } from '../../src/application/price/candidates.js'
import { ItadGame } from '../../src/infrastructure/itad/client.js'
import { createCapturingLogger } from '../helpers/harness.js'
import { systemClock } from '../../src/application/ports/clock.js'

function createService(options: { config?: Record<string, string>; translator?: (query: string) => Promise<string>; clock?: typeof systemClock } = {}) {
  const config = { priceCurrency: 'CNY', priceRegion: 'CN', priceCompareRegions: 'NONE', ...options.config }
  const itad = {
    lookupSteamAppid: vi.fn(async (_appid: unknown): Promise<ItadGame | null> => null),
    searchGames: vi.fn(async (_query: string, _limit?: number) => ({ games: [] as ItadGame[], status: 'EMPTY', provider: 'steam', retryable: false, used_fallback: false })),
    getPriceSummary: vi.fn(async (_id: string, _region?: string, _options?: { timeoutMs?: number }): Promise<Record<string, unknown>> => ({})),
  }
  const store = {
    fetchRegionPrice: vi.fn(async (_appid: unknown, _region?: string | null, _deadline?: number | null): Promise<Record<string, unknown> | null> => null),
    fetchGameDetails: vi.fn(async (_appid: unknown, _language?: string | null, _country?: string | null, _deadline?: number | null): Promise<Record<string, unknown> | null> => null),
    fetchGameReviewsBoth: vi.fn(async (_appid: unknown): Promise<{ all?: unknown; schinese?: unknown } | null> => null),
  }
  const { logger } = createCapturingLogger()
  const service = new PriceQueryService({
    itad: itad as never,
    store: store as never,
    config: () => config as never,
    clock: options.clock ?? systemClock,
    logger,
    translator: options.translator,
  })
  return { service, config, itad, store }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('PriceQueryServiceTests (ported from test_price_query.py)', () => {
  it('test_settings_returns_typed_named_values', () => {
    const { service } = createService()
    expect(service.settings()).toEqual({ currency: 'CNY', region: 'CN', compareRegion: 'NONE' })
  })

  it('test_settings_rejects_unknown_values_and_keeps_twd', () => {
    const { service } = createService({ config: { priceCurrency: 'TWD', priceRegion: 'ZZ', priceCompareRegions: 'XX,UA' } })
    expect(service.settings()).toEqual({ currency: 'TWD', region: 'TW', compareRegion: 'NONE' })
  })

  it('test_settings_missing_compare_region_means_no_compare', () => {
    const { service } = createService({ config: { priceCurrency: 'JPY', priceRegion: '', priceCompareRegions: '' } })
    expect(service.settings()).toEqual({ currency: 'JPY', region: 'JP', compareRegion: 'NONE' })
  })

  it('test_resolve_games_uses_store_url_lookup', async () => {
    const { service, itad } = createService()
    const game = new ItadGame('itad1', 'Elden Ring', '', '', '', '1245620')
    itad.lookupSteamAppid.mockResolvedValue(game)

    const resolved = await service.resolveGames('https://store.steampowered.com/app/1245620/')

    expect(resolved.games).toEqual([game])
    expect(resolved.status).toBe('SUCCESS')
    expect(itad.lookupSteamAppid).toHaveBeenCalledWith('1245620')
    expect(itad.searchGames).not.toHaveBeenCalled()
  })

  it('test_resolve_games_keeps_steam_only_when_lookup_fails', async () => {
    const { service, itad } = createService()
    itad.lookupSteamAppid.mockResolvedValue(null)

    const resolved = await service.resolveGames('https://store.steampowered.com/app/1245620/')

    expect(resolved.games).toHaveLength(1)
    expect(resolved.status).toBe('SUCCESS')
    expect(resolved.games[0]!.id).toBe('steam:1245620')
    expect(resolved.games[0]!.itadId).toBe('')
    expect(resolved.games[0]!.appid).toBe('1245620')
    expect(itad.searchGames).not.toHaveBeenCalled()
  })

  it('test_build_card_skips_itad_price_for_steam_only_identity', async () => {
    const { service, itad, store } = createService()
    const game = new ItadGame('steam:1245620', 'ELDEN RING', '', '', '', '1245620')
    store.fetchGameDetails.mockResolvedValue({
      name: 'ELDEN RING',
      store_appid: '1245620',
      price_overview: { final: 29800, initial: 29800, currency: 'CNY', discount_percent: 0 },
    })

    const card = await service.buildCard(game, { includeReviews: false })

    expect(itad.getPriceSummary).not.toHaveBeenCalled()
    expect(card.detail!.name).toBe('ELDEN RING')
    expect(card.currentPrice.source).toBe('steam_store')
    expect(card.currentPrice.value).toBe(298)
    expect(card.summary).toEqual({})
  })

  it('test_resolve_games_translates_chinese_when_search_empty', async () => {
    const translated = new ItadGame('itad1', 'Elden Ring', '', '', '', '1245620')
    const translator = vi.fn(async () => 'Elden Ring')
    const { service, itad } = createService({ translator })
    itad.searchGames
      .mockResolvedValueOnce({ games: [], status: 'EMPTY', provider: 'steam', retryable: false, used_fallback: false })
      .mockResolvedValueOnce({ games: [translated], status: 'SUCCESS', provider: 'itad', retryable: false, used_fallback: false })

    const resolved = await service.resolveGames('艾尔登法环')

    expect(resolved.games).toEqual([translated])
    expect(resolved.used_fallback).toBe(true)
    expect(translator).toHaveBeenCalledWith('艾尔登法环')
    expect(itad.searchGames.mock.calls.map((call) => call[0])).toEqual(['艾尔登法环', 'Elden Ring'])
  })

  it('test_resolve_games_does_not_translate_timeout', async () => {
    const translator = vi.fn(async () => 'Elden Ring')
    const { service, itad } = createService({ translator })
    itad.searchGames.mockResolvedValue({ games: [], status: 'TIMEOUT', provider: 'itad', retryable: true, used_fallback: true })

    const resolved = await service.resolveGames('艾尔登法环')

    expect(resolved.status).toBe('TIMEOUT')
    expect(translator).not.toHaveBeenCalled()
    expect(itad.searchGames).toHaveBeenCalledTimes(1)
  })

  it('test_build_card_falls_back_when_primary_itad_region_has_no_price', async () => {
    const { service, itad, store } = createService()
    const game = new ItadGame('itad1', 'Locked', '', '', '', '1')
    itad.getPriceSummary.mockResolvedValueOnce({ current_price: null }).mockResolvedValueOnce({ current_price: 99, region: 'HK' })
    store.fetchGameDetails.mockResolvedValue({ name: 'Locked', _store_region: 'HK', store_appid: '1' })
    store.fetchGameReviewsBoth.mockResolvedValue({ all: {}, schinese: {} })

    const card = await service.buildCard(game)

    expect(card.summary.current_price).toBe(99)
    expect(card.locked).toBe(true)
    expect(card.storeMessage).toContain('当前游戏锁')
    expect(card.currentPrice.requestedRegion).toBe('CN')
    expect(card.currentPrice.actualRegion).toBe('HK')
    expect(card.currentPrice.isFallback).toBe(true)
    expect(card.summary.source).toBe('itad')
    expect(card.regionPrices).not.toHaveProperty('CN')
    expect(itad.getPriceSummary.mock.calls.map((call) => [call[0], call[1], call[2]])).toEqual([
      ['itad1', 'CN', { timeoutMs: 4 }],
      ['itad1', 'HK', { timeoutMs: 4 }],
    ])
  })

  it('test_core_timeout_does_not_wait_for_enhancements', async () => {
    vi.useFakeTimers()
    const { service, store } = createService()
    const game = new ItadGame('itad1', 'Slow', '', '', '', '1')
    store.fetchGameDetails.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
      return { name: 'Slow' }
    })
    service.coreBudgetSeconds = 0.01
    service.totalBudgetSeconds = 0.2

    const pending = service.buildCard(game)
    const assertion = expect(pending).rejects.toMatchObject({ name: 'TimeoutError' })
    await vi.advanceTimersByTimeAsync(20)
    await assertion
    expect(store.fetchGameReviewsBoth).not.toHaveBeenCalled()
  })

  it('test_enhancement_timeout_keeps_core_card', async () => {
    vi.useFakeTimers()
    const { service, config, itad, store } = createService()
    const game = new ItadGame('itad1', 'Core', '', '', '', '1')
    itad.getPriceSummary.mockResolvedValue({ current_price: 42, currency: 'CNY' })
    service.coreBudgetSeconds = 0.2
    service.totalBudgetSeconds = 0.23
    service.regionAttemptSeconds = 0.05
    config.priceCompareRegions = 'UA'
    store.fetchGameDetails.mockResolvedValue({ name: 'Core', store_appid: '1' })
    store.fetchRegionPrice.mockImplementation(async (_appid, region) => {
      if (region === 'UA') {
        await new Promise((resolve) => setTimeout(resolve, 300))
        return { current_price: 10, region: 'UA', currency: 'UAH' }
      }
      return { current_price: 42, region, currency: 'CNY' }
    })
    store.fetchGameReviewsBoth.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300))
      return { all: { text: '好评' } }
    })

    const pending = service.buildCard(game)
    await vi.advanceTimersByTimeAsync(250)
    const card = await pending

    expect(card.summary.current_price).toBe(42)
    expect(card.detail!.name).toBe('Core')
    expect(card.reviews).toBeNull()
    expect(card.regionPrices).not.toHaveProperty('UA')
  })

  it('test_current_price_prefers_itad_over_store', async () => {
    const { service, itad, store } = createService()
    const game = new ItadGame('itad1', 'Priced', '', '', '', '1')
    itad.getPriceSummary.mockResolvedValue({
      current_price: 42,
      current_regular: 60,
      currency: 'CNY',
      cut: 30,
      steam_low: 21,
      steam_low_currency: 'CNY',
      steam_low_cut: 65,
      history_low: 9,
    })
    store.fetchGameDetails.mockResolvedValue({
      name: 'Priced',
      price_overview: { final: 9900, initial: 12800, currency: 'CNY', discount_percent: 23 },
    })

    const card = await service.buildCard(game, { includeReviews: false })

    expect(card.currentPrice.source).toBe('itad_steam')
    expect(card.currentPrice.value).toBe(42)
    expect(card.historyLow.source).toBe('itad_steam_store_low')
    expect(card.historyLow.value).toBe(21)
  })

  it('test_current_price_uses_store_when_itad_has_no_price', async () => {
    const { service, store } = createService()
    const game = new ItadGame('itad1', 'Store', '', '', '', '1')
    store.fetchGameDetails.mockResolvedValue({
      name: 'Store',
      price_overview: { final: 9900, initial: 12800, currency: 'CNY', discount_percent: 23 },
    })

    const card = await service.buildCard(game, { includeReviews: false })

    expect(card.currentPrice.source).toBe('steam_store')
    expect(card.currentPrice.value).toBe(99)
    expect(card.currentPrice.isFallback).toBe(false)
    expect(card.historyLow.source).toBe('none')
    expect(card.historyLow.value).toBeNull()
  })

  it('test_store_fallback_price_is_not_shown_as_primary_region', async () => {
    const { service, store } = createService()
    const game = new ItadGame('itad1', 'Locked', '', '', '', '1')
    store.fetchGameDetails.mockResolvedValue({
      name: 'Locked',
      store_appid: '1',
      _store_region: 'HK',
      _requested_region: 'CN',
      _store_fallback: true,
      price_overview: { final: 12800, initial: 12800, currency: 'HKD', discount_percent: 0 },
    })
    store.fetchRegionPrice.mockResolvedValue({
      current_price: 128,
      current_regular: 128,
      currency: 'HKD',
      cut: 0,
      region: 'HK',
      requested_region: 'CN',
      is_fallback: true,
      source: 'steam_store',
    })

    const card = await service.buildCard(game, { includeReviews: false })

    expect(card.currentPrice.actualRegion).toBe('HK')
    expect(card.currentPrice.requestedRegion).toBe('CN')
    expect(card.currentPrice.isFallback).toBe(true)
    expect(card.currentPrice.source).toBe('steam_store')
    expect(card.regionPrices).not.toHaveProperty('CN')
    expect(card.regionPrices.HK!.is_fallback).toBe(true)
    expect(card.storeMessage).toContain('价格来自港区回退')
  })

  it('test_itad_region_fallback_uses_remaining_attempt_budget', async () => {
    const { service, itad, store } = createService()
    const game = new ItadGame('itad1', 'Fallback', '', '', '', '1')
    itad.getPriceSummary.mockResolvedValue({ current_price: null })
    store.fetchGameDetails.mockResolvedValue({ name: 'Fallback' })

    const card = await service.buildCard(game, { includeReviews: false })

    for (const call of itad.getPriceSummary.mock.calls) {
      expect((call[2] as { timeoutMs: number }).timeoutMs).toBeLessThanOrEqual(service.regionAttemptSeconds)
    }
    expect(card.currentPrice.source).toBe('none')
  })
})

describe('price search failure messages (ported from test_price_search_failure.py)', () => {
  it('test_user_messages_are_actionable_and_hide_internals', () => {
    const expected: Record<string, string> = {
      NOT_CONFIGURED: 'ITAD 未配置',
      TIMEOUT: '稍后重试',
      RATE_LIMITED: '稍后重试',
      AUTH_ERROR: '检查配置',
      UPSTREAM_ERROR: '稍后重试',
      INVALID_RESPONSE: '稍后重试',
    }
    for (const [status, hint] of Object.entries(expected)) {
      const message = PriceQueryService.searchMessage(status)
      expect(message).toContain(hint)
      expect(message.toLowerCase()).not.toContain('http')
      expect(message.toLowerCase()).not.toContain('traceback')
      expect(message.toLowerCase()).not.toContain('api key')
    }
  })
})

describe('PriceTTLCache (ported from test_price_cache.py)', () => {
  it('test_hit_and_expire', () => {
    let now = 100
    const cache = new PriceTTLCache({ price: 5 }, () => now)
    cache.set('price', 'appid:CN', { current_price: 10 })
    expect(cache.get('price', 'appid:CN')).toEqual({ current_price: 10 })
    now = 105
    expect(cache.get('price', 'appid:CN')).toBeNull()
  })

  it('test_clear_removes_entries', () => {
    const cache = new PriceTTLCache({ price: 5 })
    cache.set('price', 'key', 'value')
    cache.clear()
    expect(cache.get('price', 'key')).toBeNull()
  })
})

describe('PriceCandidateCache (ported from test_price_candidates.py)', () => {
  it('test_expired_selection_does_not_pick_old_game', () => {
    let now = 0
    const cache = new PriceCandidateCache(() => now)
    cache.put('group:1', [new ItadGame('old', 'Old')])
    now = PRICE_CANDIDATE_TTL_SECONDS
    expect(cache.get('group:1')).toBeNull()
    expect(cache.takeExpired('group:1')!.games[0]!.title).toBe('Old')
    expect(cache.get('group:1')).toBeNull()
  })

  it('test_active_query_is_not_overwritten', () => {
    const cache = new PriceCandidateCache(() => 10)
    cache.put('group:1', [new ItadGame('a', 'A')])
    const again = cache.put('group:1', [new ItadGame('b', 'B')])
    expect(again.games.map((game) => game.title)).toEqual(['A'])
    expect(again.queryId).toBe('0001')
  })

  it('test_selection_uses_saved_query_id', () => {
    const cache = new PriceCandidateCache(() => 1)
    const item = cache.put('group:1', [new ItadGame('a', 'A'), new ItadGame('b', 'B')])
    expect(item.queryId).toBe('0001')
    expect(cache.pop('group:1')).toBe(item)
    expect(cache.pop('group:1')).toBeNull()
  })
})
