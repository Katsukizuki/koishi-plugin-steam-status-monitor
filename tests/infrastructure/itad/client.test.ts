import { describe, expect, it, vi } from 'vitest'
import { ItadClient, ItadGame } from '../../../src/infrastructure/itad/client.js'
import { HttpStatusError, ProviderError } from '../../../src/infrastructure/clients/errors.js'
import { HttpError } from '../../../src/infrastructure/http/client.js'
import { createCapturingLogger, createScriptedTransport } from '../../helpers/harness.js'

function createClient(apiKey: string | null = 'test', storeBaseUrl = 'https://store.steampowered.com') {
  const { transport, requests } = createScriptedTransport()
  const { logger } = createCapturingLogger()
  const client = new ItadClient({ transport, logger, apiKey, storeBaseUrl })
  return { client, transport, requests }
}

describe('ITADPriceSummaryTests (ported from test_itad_price_summary.py)', () => {
  it('test_steam_only_id_is_not_real_itad_id', () => {
    const steamOnly = new ItadGame('steam:1245620', 'ELDEN RING', '', '', '', '1245620')
    const mapped = new ItadGame('itad-elden', 'ELDEN RING', '', '', '', '1245620')

    expect(steamOnly.itadId).toBe('')
    expect(mapped.itadId).toBe('itad-elden')
    expect(new ItadGame('', 'empty').itadId).toBe('')
    expect(new ItadGame('itad-x', 'x').itadId).toBe('itad-x')
  })

  it('test_prices_rejects_steam_only_identity', async () => {
    const { client, requests } = createClient()
    const post = vi.spyOn(client, 'post')

    const result = await client.getPrices('steam:1245620', 'CN')

    expect(result).toEqual({})
    expect(post).not.toHaveBeenCalled()
    expect(requests).toHaveLength(0)
  })

  it('test_steam_low_uses_store_low_not_recent_history', async () => {
    const { client } = createClient()
    vi.spyOn(client, 'getPrices').mockResolvedValue({
      id: 'elden',
      historyLow: { all: { amount: 21.6, currency: 'CNY' } },
      deals: [
        {
          shop: { id: 61, name: 'Steam' },
          price: { amount: 298, currency: 'CNY' },
          regular: { amount: 298, currency: 'CNY' },
          cut: 0,
          storeLow: { amount: 21.6, currency: 'CNY' },
        },
        {
          shop: { id: 16, name: 'Humble Store' },
          price: { amount: 402.43, currency: 'CNY' },
          regular: { amount: 402.43, currency: 'CNY' },
          cut: 0,
        },
      ],
    })

    const summary = await client.getPriceSummary('elden', 'CN')

    expect(summary.current_price).toBe(298)
    expect(summary.steam_low).toBe(21.6)
    expect(summary.steam_low_cut).toBe(93)
    expect(summary.history_low).toBe(21.6)
    expect(summary.cdk_shop).toBe('Humble Store')
    expect(summary.cdk_amount).toBe(402.43)
  })

  it('test_steam_shop_matched_by_id_when_name_missing', async () => {
    const { client } = createClient()
    vi.spyOn(client, 'getPrices').mockResolvedValue({
      id: 'elden',
      deals: [
        {
          shop: { id: 61 },
          price: { amount: 298, currency: 'CNY' },
          regular: { amount: 298, currency: 'CNY' },
          cut: 0,
          storeLow: { amount: 89.4, currency: 'CNY' },
        },
      ],
    })

    const summary = await client.getPriceSummary('elden', 'CN')

    expect(summary.steam_low).toBe(89.4)
    expect(summary.steam_low_cut).toBe(70)
    expect(summary.current_price).toBe(298)
  })
})

describe('ITADProviderErrorTests (ported from test_price_provider_errors.py)', () => {
  it('test_classifies_timeout_as_retryable', () => {
    const error = ItadClient.providerError(new HttpError('timeout', 'timeout'), '/games/prices/v3')
    expect(error).toBeInstanceOf(ProviderError)
    expect(error.code).toBe('TIMEOUT')
    expect(error.retryable).toBe(true)
  })

  it('test_classifies_auth_and_rate_limit', () => {
    const auth = ItadClient.providerError(new HttpStatusError(401), '/games/search/v1')
    const rate = ItadClient.providerError(new HttpStatusError(429), '/games/search/v1')

    expect(auth.code).toBe('AUTH_ERROR')
    expect(auth.retryable).toBe(false)
    expect(rate.code).toBe('RATE_LIMITED')
    expect(rate.retryable).toBe(true)
  })

  it('test_unconfigured_client_returns_empty_compatible_result', async () => {
    const { client, requests } = createClient(null)

    expect(await client.getPrices('game', 'CN')).toEqual({})
    expect(requests).toHaveLength(0)
  })

  it('classifies server errors as retryable and client errors as final', () => {
    expect(ItadClient.providerError(new HttpStatusError(500), '/x')).toMatchObject({ code: 'UPSTREAM_ERROR', retryable: true })
    expect(ItadClient.providerError(new HttpStatusError(404), '/x')).toMatchObject({ code: 'UPSTREAM_ERROR', retryable: false })
    expect(ItadClient.providerError(new SyntaxError('bad json'), '/x')).toMatchObject({ code: 'INVALID_RESPONSE' })
    expect(ItadClient.providerError(new HttpError('network', 'down'), '/x')).toMatchObject({ code: 'UPSTREAM_ERROR', retryable: true })
  })
})

describe('TitleMatchTests (ported from test_price_search.py)', () => {
  it('test_being_a_dik_matches_series_not_steamy_dlc', () => {
    expect(ItadClient.titleMatchesQuery('Being a DIK - Season 1', 'being a dik')).toBe(true)
    expect(ItadClient.titleMatchesQuery('Being a DIK - Season 3', 'being a dik')).toBe(true)
    expect(
      ItadClient.titleMatchesQuery("The New Han Prince 3: Brother-in-Law's Steamy Indulgence", 'being a dik'),
    ).toBe(false)
    expect(
      ItadClient.titleMatchesQuery("The New Han Prince 3: Brother-in-Law's Steamy Indulgence", 'steam price being a dik'),
    ).toBe(false)
  })

  it('test_single_token_still_matches', () => {
    expect(ItadClient.titleMatchesQuery('Being a DIK - Season 1', 'dik')).toBe(true)
    expect(ItadClient.titleMatchesQuery('Steam Machine', 'dik')).toBe(false)
    expect(ItadClient.titleMatchesQuery("The New Han Prince 3: Brother-in-Law's Steamy Indulgence", 'steam')).toBe(false)
  })

  it('test_chinese_base_game_does_not_match_english_query', () => {
    expect(ItadClient.titleMatchesQuery('艾尔登法环', 'ELDEN RING')).toBe(false)
    expect(ItadClient.titleMatchesQuery('ELDEN RING Tarnished Pack', 'ELDEN RING')).toBe(true)
  })
})

describe('SearchGamesTests (ported from test_price_search.py)', () => {
  it('test_keeps_steam_hits_when_itad_is_empty', async () => {
    const { client } = createClient()
    const steamItems = [
      { id: '1126320', name: 'Being a DIK - Season 1', tiny_image: 's1.jpg' },
      { id: '1807120', name: 'Being a DIK - Season 3', tiny_image: 's3.jpg' },
      { id: '5071090', name: "The New Han Prince 3: Brother-in-Law's Steamy Indulgence", tiny_image: 'wrong.jpg' },
    ]
    vi.spyOn(client, 'steamStoresearch').mockResolvedValueOnce([steamItems, 'SUCCESS']).mockResolvedValueOnce([[], 'EMPTY'])
    vi.spyOn(client, 'steamSearchHtml').mockResolvedValue([])
    vi.spyOn(client, 'steamEnglishTitle').mockImplementation(async (appid) =>
      ({
        '1126320': 'Being a DIK - Season 1',
        '1807120': 'Being a DIK - Season 3',
        '5071090': "The New Han Prince 3: Brother-in-Law's Steamy Indulgence",
      })[appid] ?? '',
    )
    vi.spyOn(client, 'get').mockResolvedValue([])

    const result = await client.searchGames('being a dik')

    expect(result.games.map((game) => game.appid)).toEqual(['1126320', '1807120'])
    expect(result.status).toBe('SUCCESS')
    expect(result.games.every((game) => game.id.startsWith('steam:'))).toBe(true)
  })

  it('test_html_unrelated_hits_are_ignored', async () => {
    const { client } = createClient()
    vi.spyOn(client, 'steamStoresearch').mockResolvedValue([[], 'EMPTY'])
    vi.spyOn(client, 'steamSearchHtml').mockResolvedValue([
      { id: '4287260', name: 'Rebirth: If Only I Had Grown Up Right' },
      { id: '2509780', name: '汉武大帝传-国士无双礼包' },
    ])
    vi.spyOn(client, 'get').mockResolvedValue([
      { id: 'itad-wrong', title: "The New Han Prince 3: Brother-in-Law's Steamy Indulgence" },
    ])

    const result = await client.searchGames('being a dik')

    expect(result.games).toEqual([])
    expect(result.status).toBe('EMPTY')
  })

  it('test_itad_exact_title_is_kept_fuzzy_mismatch_is_not', async () => {
    const { client } = createClient()
    vi.spyOn(client, 'steamStoresearch')
      .mockResolvedValueOnce([[{ id: '1126320', name: 'Being a DIK - Season 1', tiny_image: 's1.jpg' }], 'SUCCESS'])
      .mockResolvedValueOnce([[], 'EMPTY'])
    vi.spyOn(client, 'steamSearchHtml').mockResolvedValue([])
    vi.spyOn(client, 'steamEnglishTitle').mockResolvedValue('Being a DIK - Season 1')
    vi.spyOn(client, 'get').mockResolvedValue([
      { id: 'itad-s1', title: 'Being a DIK - Season 1' },
      { id: 'itad-wrong', title: "The New Han Prince 3: Brother-in-Law's Steamy Indulgence" },
    ])

    const result = await client.searchGames('being a dik')

    expect(result.games.map((game) => game.appid)).toEqual(['1126320'])
    expect(result.games.map((game) => game.id)).toEqual(['itad-s1'])
  })
})

describe('SteamItemRankingTests (ported from test_price_search.py)', () => {
  it('test_filter_keeps_localized_base_game_ahead_of_dlc', () => {
    const { client } = createClient()
    const items = [
      { id: '3655690', name: 'ELDEN RING Tarnished Pack', type: 'dlc' },
      { id: '1245620', name: '艾尔登法环', type: 'game' },
      { id: '2778580', name: 'ELDEN RING NIGHTREIGN', type: 'game' },
    ]

    const filtered = client.filterSteamItems(items, 'ELDEN RING', 6, true)

    expect(filtered.map((item) => item.id)).toEqual(['1245620', '2778580', '3655690'])
  })

  it('test_exact_english_title_outranks_dlc_even_without_type', () => {
    const { client } = createClient()
    const items = [
      { id: '3655690', name: 'ELDEN RING Tarnished Pack' },
      { id: '1245620', name: 'ELDEN RING' },
    ]

    const filtered = client.filterSteamItems(items, 'ELDEN RING', 6)

    expect(filtered.map((item) => item.id)).toEqual(['1245620', '3655690'])
  })
})

describe('SearchAssociationTests (ported from test_price_search.py)', () => {
  it('test_deduplicates_same_itad_id_and_binds_appid', async () => {
    const { client } = createClient()
    vi.spyOn(client, 'steamStoresearch')
      .mockResolvedValueOnce([
        [
          { id: '1245620', name: 'ELDEN RING', tiny_image: 'base.jpg' },
          { id: '1245621', name: 'ELDEN RING', tiny_image: 'alt.jpg' },
        ],
        'SUCCESS',
      ])
      .mockResolvedValueOnce([[], 'EMPTY'])
    vi.spyOn(client, 'steamSearchHtml').mockResolvedValue([])
    vi.spyOn(client, 'steamEnglishTitle').mockResolvedValue('ELDEN RING™')
    vi.spyOn(client, 'get').mockResolvedValue([{ id: 'itad-elden', title: 'ELDEN RING\x99' }])

    const result = await client.searchGames('ELDEN RING')

    expect(result.games).toHaveLength(1)
    expect(result.games[0]!.id).toBe('itad-elden')
    expect(result.games[0]!.appid).toBe('1245620')
    expect(result.games[0]!.image).toBe('base.jpg')
  })

  it('test_itad_fallback_binds_exact_steam_appid', async () => {
    const { client } = createClient()
    vi.spyOn(client, 'lookupSteamItems').mockResolvedValue([])
    vi.spyOn(client, 'get').mockResolvedValue([{ id: 'itad-elden', title: 'ELDEN RING' }])
    vi.spyOn(client, 'steamSearch').mockResolvedValue([
      { id: '1245620', name: 'ELDEN RING', tiny_image: 'base.jpg' },
      { id: '3655690', name: 'ELDEN RING Tarnished Pack' },
    ])

    const result = await client.searchGames('ELDEN RING')

    expect(result.status).toBe('SUCCESS')
    expect(result.provider).toBe('itad')
    expect(result.used_fallback).toBe(true)
    expect(result.games[0]!.id).toBe('itad-elden')
    expect(result.games[0]!.appid).toBe('1245620')
  })

  it('test_temporary_identity_is_not_matched_as_itad_id', () => {
    const matched = ItadClient.matchItadGame('ELDEN RING™', [
      new ItadGame('steam:1245620', 'ELDEN RING™'),
      new ItadGame('itad-elden', 'ELDEN RING\x99'),
    ])

    expect(matched!.id).toBe('itad-elden')
  })
})

describe('SteamEnglishTitleTests (ported from test_price_search.py)', () => {
  it('test_returns_title_without_identity_or_ranking', async () => {
    const { transport, requests } = createScriptedTransport([
      { body: { '1245620': { success: true, data: { name: 'ELDEN RING' } } } },
    ])
    const client = new ItadClient({ transport, logger: createCapturingLogger().logger, apiKey: 'test' })

    expect(await client.steamEnglishTitle('1245620')).toBe('ELDEN RING')

    const url = new URL(requests[0]!.url)
    expect(url.pathname).toBe('/api/appdetails/')
    expect(url.searchParams.get('l')).toBe('english')
    expect(url.searchParams.get('cc')).toBe('cn')
    expect(url.searchParams.get('appids')).toBe('1245620')
  })
})

describe('SearchGamesRankingTests (ported from test_price_search.py)', () => {
  it('test_prefers_elden_ring_over_tarnished_pack', async () => {
    const { client } = createClient()
    const steamItems = [
      { id: '3655690', name: 'ELDEN RING Tarnished Pack', type: 'dlc', tiny_image: 'dlc.jpg' },
      { id: '1245620', name: '艾尔登法环', type: 'game', tiny_image: 'base.jpg' },
    ]
    const titles: Record<string, string> = {
      '3655690': 'ELDEN RING Tarnished Pack',
      '1245620': 'ELDEN RING',
    }
    vi.spyOn(client, 'steamStoresearch').mockResolvedValueOnce([steamItems, 'SUCCESS']).mockResolvedValueOnce([[], 'EMPTY'])
    vi.spyOn(client, 'steamSearchHtml').mockResolvedValue([])
    vi.spyOn(client, 'steamEnglishTitle').mockImplementation(async (appid) => titles[appid] ?? '')
    vi.spyOn(client, 'get').mockResolvedValue([])

    const result = await client.searchGames('ELDEN RING')

    expect(result.games.map((game) => game.appid)).toEqual(['1245620', '3655690'])
    expect(result.games[0]!.title).toBe('ELDEN RING')
  })

  it('test_keeps_localized_base_game_when_english_title_is_missing', async () => {
    const { client } = createClient()
    vi.spyOn(client, 'steamStoresearch')
      .mockResolvedValueOnce([
        [
          { id: '3655690', name: 'ELDEN RING Tarnished Pack', type: 'dlc' },
          { id: '1245620', name: '艾尔登法环', type: 'app' },
        ],
        'SUCCESS',
      ])
      .mockResolvedValueOnce([[], 'EMPTY'])
    vi.spyOn(client, 'steamSearchHtml').mockResolvedValue([])
    vi.spyOn(client, 'steamEnglishTitle').mockResolvedValue('')
    vi.spyOn(client, 'get').mockResolvedValue([])

    const result = await client.searchGames('ELDEN RING')

    expect(result.games[0]!.appid).toBe('1245620')
  })

  it('test_itad_direct_search_failure_is_not_empty', async () => {
    const { client } = createClient()
    vi.spyOn(client, 'lookupSteamItems').mockResolvedValue([])
    vi.spyOn(client, 'get').mockRejectedValue(new ProviderError('TIMEOUT', '', { retryable: true }))

    const result = await client.searchGames('ELDEN RING')

    expect(result.games).toEqual([])
    expect(result.status).toBe('TIMEOUT')
    expect(result.provider).toBe('itad')
    expect(result.retryable).toBe(true)
    expect(result.used_fallback).toBe(true)
  })
})

describe('SearchFailureStateTests (ported from test_price_search_failure.py)', () => {
  it('test_unconfigured_itad_search_is_not_empty', async () => {
    const { client, requests } = createClient(null)
    vi.spyOn(client, 'lookupSteamItems').mockResolvedValue([])

    const result = await client.searchGames('ELDEN RING')

    expect(result.games).toEqual([])
    expect(result.status).toBe('NOT_CONFIGURED')
    expect(result.retryable).toBe(false)
    expect(result.used_fallback).toBe(true)
    expect(requests).toHaveLength(0)
  })

  it('test_search_keeps_provider_error_codes', async () => {
    for (const [code, retryable] of [
      ['AUTH_ERROR', false],
      ['RATE_LIMITED', false],
      ['UPSTREAM_ERROR', true],
      ['INVALID_RESPONSE', true],
    ] as const) {
      const { client } = createClient('secret-key')
      vi.spyOn(client, 'lookupSteamItems').mockResolvedValue([])
      vi.spyOn(client, 'get').mockRejectedValue(new ProviderError(code, '', { retryable }))

      const result = await client.searchGames('ELDEN RING')

      expect(result.status).toBe(code)
      expect(result.retryable).toBe(retryable)
      expect(JSON.stringify(result)).not.toContain('secret-key')
    }
  })

  it('test_steam_search_timeout_falls_back_to_html', async () => {
    const { client } = createClient()
    const htmlHit = [{ appid: '1245620', name: 'ELDEN RING', type: 'app' }]
    vi.spyOn(client, 'steamStoresearch').mockResolvedValue([[], 'TIMEOUT'])
    const html = vi.spyOn(client, 'steamSearchHtml').mockResolvedValue(htmlHit)

    const items = await client.steamSearch('ELDEN RING')

    expect(items).toEqual(htmlHit)
    expect(html).toHaveBeenCalledTimes(1)
  })
})

describe('ITAD client lifecycle (replaces test_itad_client_lifecycle.py)', () => {
  it('routes every request through the one injected transport, with the key in the query string', async () => {
    const { transport, requests } = createScriptedTransport([{ body: { ok: true } }, { body: { ok: true } }])
    const client = new ItadClient({ transport, logger: createCapturingLogger().logger, apiKey: 'secret-key' })

    expect(await client.get('/test', { a: 1 })).toEqual({ ok: true })
    expect(await client.post('/other', { ids: ['x'] }, { b: 2 })).toEqual({ ok: true })

    expect(requests).toHaveLength(2)
    const getUrl = new URL(requests[0]!.url)
    expect(getUrl.pathname).toBe('/test')
    expect(getUrl.searchParams.get('key')).toBe('secret-key')
    expect(getUrl.searchParams.get('a')).toBe('1')
    expect(requests[0]!.method).toBeUndefined()
    const postUrl = new URL(requests[1]!.url)
    expect(postUrl.pathname).toBe('/other')
    expect(postUrl.searchParams.get('key')).toBe('secret-key')
    expect(postUrl.searchParams.get('b')).toBe('2')
    expect(requests[1]!.method).toBe('POST')
    expect(requests[1]!.body).toBe(JSON.stringify({ ids: ['x'] }))
    expect(requests[1]!.headers).toMatchObject({ Accept: '*/*', 'Content-Type': 'application/json' })
    expect(requests.every((request) => request.timeoutMs === 20000 && request.followRedirects === true)).toBe(true)
  })

  it('uses the configurable store base for Steam searches and english titles', async () => {
    const { transport, requests } = createScriptedTransport([
      { body: { items: [{ id: '1', name: 'ELDEN RING' }] } },
      { body: { '1245620': { success: true, data: { name: 'ELDEN RING' } } } },
    ])
    const client = new ItadClient({
      transport,
      logger: createCapturingLogger().logger,
      apiKey: 'test',
      storeBaseUrl: 'https://mirror.example.com/steam',
    })

    expect(await client.steamStoresearch('ELDEN RING')).toEqual([[{ id: '1', name: 'ELDEN RING' }], 'SUCCESS'])
    expect(await client.steamEnglishTitle('1245620')).toBe('ELDEN RING')

    const searchUrl = new URL(requests[0]!.url)
    expect(searchUrl.origin).toBe('https://mirror.example.com')
    expect(searchUrl.pathname).toBe('/steam/api/storesearch/')
    expect(searchUrl.searchParams.get('term')).toBe('ELDEN RING')
    expect(searchUrl.searchParams.get('l')).toBe('english')
    expect(searchUrl.searchParams.get('cc')).toBe('cn')
    const titleUrl = new URL(requests[1]!.url)
    expect(titleUrl.pathname).toBe('/steam/api/appdetails/')
    expect(titleUrl.searchParams.get('l')).toBe('english')
  })

})
