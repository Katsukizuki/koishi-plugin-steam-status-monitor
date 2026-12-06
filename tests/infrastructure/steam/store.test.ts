/**
 * Steam 商店客户端的测试，断言值与原 Python 测试逐条一致：
 * - test_steam_store_errors.py：错误分类、详情 / 价格 / 评价的结构化错误与 GetAppReviews 迁移；
 * - test_store_region_fallback.py 的 StoreRegionFallbackTests：CN→HK→TW→JP→US 的区域回退；
 * - test_steam_store_client_lifecycle.py：原文件只测已废弃的 httpx 连接池复用，这里替换为
 *   「所有请求都走注入的唯一 HttpTransport，且 URL / 参数 / 头符合预期」的等价用例。
 *
 * Python 里 patch httpx.AsyncClient 的写法，在这里换成按脚本应答的假 HttpTransport：
 * _FakeResponse(status, payload) → { status, body }；抛 httpx.ReadTimeout / ConnectError → HttpError('timeout' / 'network')。
 */
import { describe, expect, it } from 'vitest'
import { createCapturingLogger, createFakeClock } from '../../helpers/harness.js'
import { HttpError } from '../../../src/infrastructure/http/client.js'
import type { HttpTransport, HttpRequest, HttpResponse } from '../../../src/infrastructure/http/client.js'
import { HttpStatusError, JSONDecodeError, ProviderError } from '../../../src/infrastructure/clients/errors.js'
import {
  STEAM_STORE_COOKIES,
  STEAM_STORE_HEADERS,
  SteamStoreClient,
  classifySteamStoreError,
  type SteamStoreClientOptions,
} from '../../../src/infrastructure/steam/store.js'

/** 对应原测试里的 _FakeResponse + _ScriptedClient：按脚本依次应答的商店传输。 */
interface FakeStoreResponse {
  status?: number
  body?: unknown
  error?: Error
}

function createStoreTransport(script: FakeStoreResponse[], scriptedRegions?: readonly string[]) {
  const requests: HttpRequest[] = []
  const transport: HttpTransport = {
    async request<T>(req: HttpRequest, signal?: AbortSignal): Promise<HttpResponse<T>> {
      requests.push(req)
      void signal
      const cc = (new URL(req.url).searchParams.get('cc') ?? '').toUpperCase()
      if (scriptedRegions && !scriptedRegions.includes(cc)) throw new HttpError('network', 'unscripted region')
      const next = script.shift()
      if (!next) throw new Error('unexpected Steam request')
      if (next.error) throw next.error
      const body =
        typeof next.body === 'string' || next.body === undefined ? (next.body ?? '') : JSON.stringify(next.body)
      return { status: next.status ?? 200, headers: {}, data: body as T, url: req.url }
    },
  }
  return { transport, requests }
}

function createStoreClient(
  script: FakeStoreResponse[],
  options: { scriptedRegions?: readonly string[]; overrides?: Partial<SteamStoreClientOptions> } = {},
) {
  const { transport, requests } = createStoreTransport(script, options.scriptedRegions)
  const { clock } = createFakeClock()
  const { logger } = createCapturingLogger()
  const client = new SteamStoreClient({
    transport,
    clock,
    logger,
    apiBaseUrl: 'https://api.steampowered.com',
    storeBaseUrl: 'https://store.steampowered.com',
    ...options.overrides,
  })
  return { client, requests }
}

const paramsOf = (request: HttpRequest) => new URL(request.url).searchParams

/** 对应原测试的 _payload：success=false 时 data 为空对象。 */
const payload = (success: boolean, data: Record<string, unknown> = {}) => ({
  status: 200,
  body: { '1034140': { success, ...(success ? { data } : {}) } },
})

/** 对应原测试的 _reviews_payload。 */
const reviewsPayload = (summary: Record<string, unknown>) => ({
  status: 200,
  body: { response: { query_summary: summary } },
})

/** 对应原测试的 _RegionClient：按 cc（可再按 l）查表的商店传输。 */
interface RegionCall {
  appids: string
  cc: string
  lang: string
}

function createRegionClient(options: {
  payloads?: Record<string, unknown>
  languagePayloads?: Record<string, unknown>
  errors?: Record<string, Error>
}) {
  const calls: RegionCall[] = []
  const requests: HttpRequest[] = []
  const transport: HttpTransport = {
    async request<T>(req: HttpRequest): Promise<HttpResponse<T>> {
      requests.push(req)
      const params = new URL(req.url).searchParams
      const appids = params.get('appids') ?? ''
      const cc = (params.get('cc') ?? '').toUpperCase()
      const lang = params.get('l') ?? ''
      if (!appids) throw new Error('400 Bad Request: missing appids')
      calls.push({ appids, cc, lang })
      if (options.errors?.[cc]) throw options.errors[cc]
      const body =
        options.languagePayloads?.[`${cc}|${lang}`] ?? options.payloads?.[cc] ?? { '1034140': { success: false } }
      return { status: 200, headers: {}, data: JSON.stringify(body) as T, url: req.url }
    },
  }
  const { clock } = createFakeClock()
  const { logger } = createCapturingLogger()
  const client = new SteamStoreClient({
    transport,
    clock,
    logger,
    apiBaseUrl: 'https://api.steampowered.com',
    storeBaseUrl: 'https://store.steampowered.com',
  })
  return { client, calls, requests }
}

describe('classify_steam_store_error (ported from test_steam_store_errors.py)', () => {
  it('classifies timeout, rate limit and invalid json (ported from test_classifies_timeout_rate_limit_and_invalid_json)', () => {
    const timeout = classifySteamStoreError(new HttpError('timeout', 'timeout'))
    const rate = classifySteamStoreError(new HttpStatusError(429))
    const invalid = classifySteamStoreError(new JSONDecodeError('bad'))

    expect(timeout.code).toBe('TIMEOUT')
    expect(timeout.retryable).toBe(true)
    expect(rate.code).toBe('RATE_LIMITED')
    expect(invalid.code).toBe('INVALID_RESPONSE')
    expect(timeout).toBeInstanceOf(ProviderError)
  })
})

describe('SteamStoreStructuredErrorTests (ported from test_steam_store_errors.py)', () => {
  it('region lock continues fallback and records reason (ported from test_region_lock_continues_fallback_and_records_reason)', async () => {
    const { client } = createStoreClient([
      payload(false),
      payload(true, { name: 'Subverse', price_overview: { currency: 'HKD', final: 24900, initial: 24900 } }),
    ])
    const detail = await client.fetchGameDetails('1034140', 'schinese', 'CN')

    expect(detail!._store_region).toBe('HK')
    expect(detail!._store_status).toBe('REGION_LOCKED')
    expect(detail!._store_fallback).toBe(true)
    expect(detail!._requested_region).toBe('CN')
  })

  it('aliased response key still returns price and details (ported from test_aliased_response_key_still_returns_price_and_details)', async () => {
    const aliased = {
      '2855530': {
        success: true,
        data: {
          name: '艾尔登法环',
          steam_appid: 1245620,
          release_date: { date: '2022 年 2 月 24 日' },
          developers: ['FromSoftware, Inc.'],
          price_overview: { currency: 'CNY', final: 29800, initial: 29800, discount_percent: 0 },
        },
      },
    }
    const { client } = createStoreClient([{ body: aliased }, { body: aliased }], { scriptedRegions: ['CN'] })
    const detail = await client.fetchGameDetails('1245620', 'schinese', 'CN')
    const price = await client.fetchRegionPrice('1245620', 'CN')

    expect(detail!.name).toBe('艾尔登法环')
    expect((detail!.release_date as Record<string, unknown>).date).toBe('2022 年 2 月 24 日')
    expect(detail!._store_region).toBe('CN')
    expect(detail!._store_fallback).toBe(false)
    expect(price!.current_price).toBe(298.0)
    expect(price!.currency).toBe('CNY')
    expect(price!.region).toBe('CN')
  })

  it('missing product does not look like network failure (ported from test_missing_product_does_not_look_like_network_failure)', async () => {
    const { client, requests } = createStoreClient([{ body: {} }, { body: {} }, { body: {} }, { body: {} }, { body: {} }, { body: {} }, { body: {} }, { body: {} }, { body: {} }, { body: {} }])
    const detail = await client.fetchGameDetails('1034140', 'schinese', 'CN')

    expect(detail).toBeNull()
    expect(client.lastStoreError!.code).toBe('NOT_FOUND')
    expect(requests).toHaveLength(10)
  })

  it('network failure is classified and still tries next region (ported from test_network_failure_is_classified_and_still_tries_next_region)', async () => {
    const { client } = createStoreClient([
      { error: new HttpError('network', 'down') },
      payload(true, { name: 'Subverse' }),
    ])
    const detail = await client.fetchGameDetails('1034140', 'schinese', 'CN')

    expect(detail!.name).toBe('Subverse')
    expect(detail!._store_region).toBe('HK')
    expect(detail!._store_errors[0]!.code).toBe('UPSTREAM_ERROR')
  })

  it('invalid json is not swallowed as empty product (ported from test_invalid_json_is_not_swallowed_as_empty_product)', async () => {
    const { client, requests } = createStoreClient([{ body: '{bad json' }], { scriptedRegions: ['US'] })
    const price = await client.fetchRegionPrice('1034140', 'US')

    expect(price).toBeNull()
    expect(client.lastStoreError!.code).toBe('INVALID_RESPONSE')
    expect(requests).toHaveLength(1)
  })

  it('no price is distinct from region lock (ported from test_no_price_is_distinct_from_region_lock)', async () => {
    const { client } = createStoreClient([payload(true, { name: 'Free Sample' })], { scriptedRegions: ['US'] })
    const price = await client.fetchRegionPrice('1034140', 'US')

    expect(price).toBeNull()
    expect(client.lastStoreError!.code).toBe('NO_PRICE')
  })

  it('review failure does not block the other language (ported from test_review_failure_does_not_block_the_other_language)', async () => {
    const { client } = createStoreClient([
      { error: new HttpError('timeout', 'reviews') },
      { body: { response: { query_summary: { total_reviews: 10, total_positive: 9 } } } },
    ])
    const reviews = await client.fetchGameReviewsBoth('1034140')

    expect(reviews.all).toBeNull()
    expect(reviews.schinese!.text).toBe('特别好评')
    // 成功侧会清掉暂存的错误，避免 last_store_error 长期残留陈旧诊断
    expect(client.lastStoreError).toBeNull()
  })

  it('review failure is recorded when all sides fail (ported from test_review_failure_is_recorded_when_all_sides_fail)', async () => {
    const { client } = createStoreClient([
      { error: new HttpError('timeout', 'reviews') },
      { error: new HttpError('timeout', 'reviews') },
    ])
    const reviews = await client.fetchGameReviewsBoth('1034140')

    expect(reviews.all).toBeNull()
    expect(reviews.schinese).toBeNull()
    expect(client.lastStoreError!.code).toBe('TIMEOUT')
    expect(client.lastStoreError!.retryable).toBe(true)
  })
})

describe('SteamReviewMigrationTests (ported from test_steam_store_errors.py)', () => {
  it('uses GetAppReviews endpoint with GET only (ported from test_uses_getappreviews_endpoint_with_get_only)', async () => {
    const { client, requests } = createStoreClient([
      reviewsPayload({
        review_score: 9,
        review_score_desc: 'Overwhelmingly Positive',
        total_positive: 102003,
        total_negative: 3415,
        total_reviews: 105418,
      }),
    ])
    const result = await client.reviewSummary('238320', null)

    const url = requests[0]!.url
    expect(url).toContain('IUserReviewsService/GetAppReviews/v1/')
    expect(url).not.toContain('appreviews')
    // 必须锁死 host：这个 bug 的成因正是被指到 store.steampowered.com
    expect(url.startsWith('https://api.steampowered.com/')).toBe(true)
    // 该接口只接受 GET（POST 返回 405）；请求体不存在
    expect(requests[0]!.method ?? 'GET').not.toBe('POST')
    expect(requests[0]!.body).toBeUndefined()
    expect(result!.text).toBe('好评如潮')
    expect(result!.percent).toBe(97)
    expect(result!.total).toBe(105418)
  })

  it('language argument maps to languages array (ported from test_language_argument_maps_to_languages_array)', async () => {
    const { client, requests } = createStoreClient([
      reviewsPayload({ total_reviews: 10, total_positive: 9 }),
      reviewsPayload({ total_reviews: 10, total_positive: 9 }),
    ])
    await client.reviewSummary('238320', null)
    await client.reviewSummary('238320', 'schinese')

    const first = JSON.parse(paramsOf(requests[0]!).get('input_json')!)
    const second = JSON.parse(paramsOf(requests[1]!).get('input_json')!)
    expect(first.languages).toEqual(['all'])
    expect(second.languages).toEqual(['schinese'])
    expect(first.num_per_page).toBe(1)
    expect(first.review_type).toBe(0)
  })

  it('review score desc drives chinese label (ported from test_review_score_desc_drives_chinese_label)', async () => {
    // 不传 review_score，逼 desc 分支真正执行（此前同时传 score 导致 desc 未被覆盖）。
    const cases: Array<[string, string]> = [
      ['Overwhelmingly Positive', '好评如潮'],
      ['Very Positive', '特别好评'],
      ['Positive', '好评'],
      ['Mostly Positive', '多半好评'],
      ['Mixed', '褒贬不一'],
      ['Mostly Negative', '多半差评'],
      ['Negative', '差评'],
      ['Very Negative', '特别差评'],
      ['Overwhelmingly Negative', '差评如潮'],
    ]
    for (const [desc, expected] of cases) {
      const { client } = createStoreClient([
        reviewsPayload({ review_score_desc: desc, total_positive: 5, total_negative: 5, total_reviews: 10 }),
      ])
      const result = await client.reviewSummary('570', null)
      expect(result!.text, `desc=${desc}`).toBe(expected)
    }
  })

  it('review score wins over desc and is case insensitive (ported from test_review_score_wins_over_desc_and_is_case_insensitive)', async () => {
    // score 存在时优先；desc 归一化要容忍大小写与首尾空白。
    const { client } = createStoreClient([
      reviewsPayload({ review_score: 9, review_score_desc: 'Mixed', total_positive: 9, total_negative: 1, total_reviews: 10 }),
      reviewsPayload({ review_score_desc: '  OVERWHELMINGLY POSITIVE ', total_positive: 9, total_negative: 1, total_reviews: 10 }),
    ])
    const byScore = await client.reviewSummary('570', null)
    const byDesc = await client.reviewSummary('570', null)

    expect(byScore!.text).toBe('好评如潮')
    expect(byDesc!.text).toBe('好评如潮')
  })

  it('review score takes precedence over percent (ported from test_review_score_takes_precedence_over_percent)', async () => {
    // Steam 官方加权档位与纯好评率可能不一致，此时应以官方档位为准。
    const { client } = createStoreClient([
      reviewsPayload({
        // 100% 好评率会算出「好评如潮」，但官方只给 Mixed
        review_score: 5,
        review_score_desc: 'Mixed',
        total_positive: 10,
        total_negative: 0,
        total_reviews: 10,
      }),
    ])
    const result = await client.reviewSummary('570', null)

    expect(result!.text).toBe('褒贬不一')
    expect(result!.percent).toBe(100)
  })

  it('percent is fallback when score missing (ported from test_percent_is_fallback_when_score_missing)', async () => {
    const { client } = createStoreClient([reviewsPayload({ total_reviews: 100, total_positive: 82 })])
    const result = await client.reviewSummary('570', null)

    expect(result!.text).toBe('特别好评')
    expect(result!.percent).toBe(82)
  })

  it('empty response becomes none not placeholder (ported from test_empty_response_becomes_none_not_placeholder)', async () => {
    // 下架/非法 appid 的 200 + {"response":{}} 应整体降级为 None，不画「暂无评价」占位。
    const { client } = createStoreClient([{ body: { response: {} } }])
    const result = await client.reviewSummary('999999999', null)

    expect(result).toBeNull()
    expect(client.lastStoreError).toBeNull()
  })

  it('unexpected response shapes are tolerated (ported from test_unexpected_response_shapes_are_tolerated)', async () => {
    // body / response / query_summary 三层都可能是非 dict，均不得抛异常。
    const shapes: Array<{ body: unknown; status?: number }> = [
      { body: [1, 2, 3] },
      { body: { response: [] } },
      { body: { response: { query_summary: 'oops' } } },
    ]
    for (const shape of shapes) {
      const { client } = createStoreClient([shape])
      const result = await client.reviewSummary('570', null)
      expect(result).toBeNull()
    }
  })

  it('score table covers all nine tiers (ported from test_score_table_covers_all_nine_tiers)', async () => {
    const cases: Record<number, string> = {
      9: '好评如潮',
      8: '特别好评',
      7: '好评',
      6: '多半好评',
      5: '褒贬不一',
      4: '多半差评',
      3: '差评',
      2: '特别差评',
      1: '差评如潮',
    }
    for (const [score, expected] of Object.entries(cases)) {
      const { client } = createStoreClient([
        reviewsPayload({ review_score: Number(score), total_positive: 5, total_negative: 5, total_reviews: 10 }),
      ])
      const result = await client.reviewSummary('570', null)
      expect(result!.text, `score=${score}`).toBe(expected)
    }
  })

  it('gather isolates unexpected side effect (ported from test_gather_isolates_unexpected_side_effect)', async () => {
    // 一侧抛未捕获异常时，另一侧结果仍要保留。
    const { client } = createStoreClient([
      reviewsPayload({ total_reviews: 10, total_positive: 9, review_score: 8 }),
    ])
    const original = client.reviewSummary.bind(client)
    let calls = 0
    client.reviewSummary = async (appid, language = 'all', signal) => {
      calls += 1
      if (calls === 1) throw new Error('reviews exploded')
      return original(appid, language, signal)
    }

    const reviews = await client.fetchGameReviewsBoth('570')

    expect(reviews.all).toBeNull()
    expect(reviews.schinese!.text).toBe('特别好评')
  })

  it('superscript appid does not escape (ported from test_superscript_appid_does_not_escape)', async () => {
    // isdigit() 接受域比 int() 宽：'²' 必须被拦在请求之外，不能抛穿。
    const { client, requests } = createStoreClient([])
    const result = await client.reviewSummary('\u00b2', null)

    expect(result).toBeNull()
    expect(requests).toHaveLength(0)
  })

  it('zero total becomes no reviews (ported from test_zero_total_becomes_no_reviews)', async () => {
    const { client } = createStoreClient([reviewsPayload({ total_reviews: 0, total_positive: 0 })])
    const result = await client.reviewSummary('570', null)

    expect(result!.text).toBe('暂无评价')
    expect(result!.percent).toBeNull()
  })

  it('rate limit is classified (ported from test_rate_limit_is_classified)', async () => {
    const { client } = createStoreClient([{ status: 429, body: { response: {} } }])
    const result = await client.reviewSummary('570', null)

    expect(result).toBeNull()
    expect(client.lastStoreError!.code).toBe('RATE_LIMITED')
    expect(client.lastStoreError!.retryable).toBe(true)
  })

  it('non numeric appid skips request (ported from test_non_numeric_appid_skips_request)', async () => {
    const { client, requests } = createStoreClient([])
    const result = await client.reviewSummary('abc', null)

    expect(result).toBeNull()
    expect(requests).toHaveLength(0)
  })
})

describe('store client lifecycle (ported from test_steam_store_client_lifecycle.py)', () => {
  it('every store request goes through the single injected transport with the age-gate cookies and browser headers (replaces the httpx pool reuse from test_steam_store_client_lifecycle.py)', async () => {
    // 原测试断言 httpx 连接池被复用、aclose 被调用；连接池已由 HttpClient 统一管理，
    // 这里等价地断言：客户端的所有请求都走同一个注入的 transport，并带上原实现的 Cookie 与浏览器头。
    const { client, requests } = createStoreClient([
      payload(true, { name: 'Subverse' }),
      reviewsPayload({ total_reviews: 10, total_positive: 9 }),
    ])

    const detail = await client.fetchGameDetails('1034140', 'schinese', 'CN')
    const review = await client.reviewSummary('1034140', null)

    expect(detail!.name).toBe('Subverse')
    expect(review!.text).toBe('特别好评')
    expect(requests).toHaveLength(2)

    const detailsUrl = new URL(requests[0]!.url)
    expect(`${detailsUrl.origin}${detailsUrl.pathname}`).toBe('https://store.steampowered.com/api/appdetails')
    expect(detailsUrl.searchParams.get('appids')).toBe('1034140')
    expect(detailsUrl.searchParams.get('l')).toBe('schinese')
    expect(detailsUrl.searchParams.get('cc')).toBe('cn')

    const reviewsUrl = new URL(requests[1]!.url)
    expect(`${reviewsUrl.origin}${reviewsUrl.pathname}`).toBe(
      'https://api.steampowered.com/IUserReviewsService/GetAppReviews/v1/',
    )

    for (const request of requests) {
      expect(request.headers!.Cookie).toBe(
        Object.entries(STEAM_STORE_COOKIES)
          .map(([name, value]) => `${name}=${value}`)
          .join('; '),
      )
      expect(request.headers!['User-Agent']).toBe(STEAM_STORE_HEADERS['User-Agent'])
      expect(request.headers!.Accept).toBe(STEAM_STORE_HEADERS.Accept)
    }
  })

  it('a client that was never initialized still routes every request through the injected transport (replaces the httpx fallback from test_steam_store_client_lifecycle.py)', async () => {
    // 原测试断言未初始化连接池时会用临时 client 并 aclose；这里断言不做任何初始化也能完整工作。
    const { client, requests } = createStoreClient([
      { body: { '730': { success: false } } },
      { body: { '730': { success: false } } },
      { body: { '730': { success: false } } },
      { body: { '730': { success: false } } },
      { body: { '730': { success: false } } },
      { body: { '730': { success: false } } },
      { body: { '730': { success: false } } },
      { body: { '730': { success: false } } },
      { body: { '730': { success: false } } },
      { body: { '730': { success: false } } },
    ])

    const detail = await client.fetchGameDetails('730')

    expect(detail).toBeNull()
    expect(requests).toHaveLength(10)
    for (const request of requests) {
      const url = new URL(request.url)
      expect(`${url.origin}${url.pathname}`).toBe('https://store.steampowered.com/api/appdetails')
      expect(url.searchParams.get('appids')).toBe('730')
    }
  })
})

describe('StoreRegionFallbackTests (ported from test_store_region_fallback.py)', () => {
  it('details fall back from CN to HK (ported from test_details_fall_back_from_cn_to_hk)', async () => {
    const { client, calls, requests } = createRegionClient({
      payloads: {
        CN: { '1034140': { success: false } },
        HK: {
          '1034140': {
            success: true,
            data: {
              name: 'Subverse',
              price_overview: {
                currency: 'HKD',
                initial: 24900,
                final: 24900,
                discount_percent: 0,
                final_formatted: 'HK$ 249.00',
              },
            },
          },
        },
      },
    })

    const detail = await client.fetchGameDetails('1034140', 'schinese', 'CN')

    expect(detail!.name).toBe('Subverse')
    expect(detail!._store_region).toBe('HK')
    expect(calls).toEqual([
      { appids: '1034140', cc: 'CN', lang: 'schinese' },
      { appids: '1034140', cc: 'HK', lang: 'schinese' },
    ])
    // 原 Python 测试断言 client 级 cookies 生效；这里等价断言每个请求都带年龄墙 Cookie。
    expect(requests[0]!.headers!.Cookie).toContain(`wants_mature_content=${STEAM_STORE_COOKIES.wants_mature_content}`)
  })

  it('region price uses actual unlocked region (ported from test_region_price_uses_actual_unlocked_region)', async () => {
    const { client } = createRegionClient({
      payloads: {
        CN: { '1034140': { success: false } },
        HK: {
          '1034140': {
            success: true,
            data: {
              name: 'Subverse',
              price_overview: {
                currency: 'HKD',
                initial: 24900,
                final: 24900,
                discount_percent: 0,
                final_formatted: 'HK$ 249.00',
              },
            },
          },
        },
      },
    })

    const price = await client.fetchRegionPrice('1034140', 'CN')

    expect(price!.region).toBe('HK')
    expect(price!.currency).toBe('HKD')
    expect(price!.current_price).toBe(249.0)
    // Python 侧还把价格摘要折算成 CNY 验证 summary_to_currency；纯工具的等价断言在 tests/domain/price。
    expect(price!.region).not.toBe('CN')
  })

  it('preferred region success does not fallback (ported from test_preferred_region_success_does_not_fallback)', async () => {
    const { client, calls } = createRegionClient({
      payloads: {
        US: {
          '1034140': {
            success: true,
            data: {
              name: 'Subverse',
              price_overview: { currency: 'USD', initial: 3999, final: 3999, discount_percent: 0 },
            },
          },
        },
      },
    })

    const detail = await client.fetchGameDetails('1034140', 'schinese', 'US')
    const price = await client.fetchRegionPrice('1034140', 'US')

    expect(detail!._store_region).toBe('US')
    expect(price!.region).toBe('US')
    expect(calls[0]).toEqual({ appids: '1034140', cc: 'US', lang: 'schinese' })
    expect(calls.some((call) => call.cc === 'HK')).toBe(false)
  })

  it('CN timeout still tries HK (ported from test_cn_timeout_still_tries_hk)', async () => {
    const { client, calls } = createRegionClient({
      payloads: {
        HK: {
          '1034140': {
            success: true,
            data: {
              name: 'Subverse',
              price_overview: {
                currency: 'HKD',
                initial: 24900,
                final: 24900,
                discount_percent: 0,
                final_formatted: 'HK$ 249.00',
              },
            },
          },
        },
      },
      errors: { CN: new HttpError('timeout', 'cn timeout') },
    })

    const detail = await client.fetchGameDetails('1034140', 'schinese', 'CN')

    expect(detail!._store_region).toBe('HK')
    expect(calls).toEqual([
      { appids: '1034140', cc: 'CN', lang: 'schinese' },
      { appids: '1034140', cc: 'HK', lang: 'schinese' },
    ])
  })

  it('region fallback stops when attempt budget is spent (ported from test_region_fallback_stops_when_attempt_budget_is_spent)', async () => {
    const { client, calls } = createRegionClient({})
    const deadline = -10 // 假时钟的 monotonicMs() 为 0，对应 Python 的 loop.time() - 0.01

    const detail = await client.fetchGameDetails('1034140', 'schinese', 'CN', deadline)

    expect(detail).toBeNull()
    expect(calls).toEqual([])
    expect(client.lastStoreError!.code).toBe('TIMEOUT')
  })

  it('schinese failure falls back to english (ported from test_schinese_failure_falls_back_to_english)', async () => {
    const { client, calls, requests } = createRegionClient({
      languagePayloads: {
        'CN|schinese': { '1034140': { success: false } },
        'HK|schinese': { '1034140': { success: false } },
        'TW|schinese': { '1034140': { success: false } },
        'JP|schinese': { '1034140': { success: false } },
        'US|schinese': { '1034140': { success: false } },
        'CN|english': {
          '1034140': {
            success: true,
            data: {
              name: 'Subverse',
              short_description: 'Adult sci-fi shooter.',
              genres: [{ description: 'Action' }],
            },
          },
        },
      },
    })

    const detail = await client.fetchGameDetails('1034140', 'schinese', 'CN')

    expect(detail!.name).toBe('Subverse')
    expect(detail!._store_region).toBe('CN')
    expect(detail!._store_language).toBe('english')
    expect(calls).toContainEqual({ appids: '1034140', cc: 'US', lang: 'schinese' })
    expect(calls).toContainEqual({ appids: '1034140', cc: 'CN', lang: 'english' })
    // 原 Python 测试断言 client 级 cookies 与 STEAM_STORE_COOKIES 一致；这里等价断言整个 Cookie 头。
    expect(requests[0]!.headers!.Cookie).toBe(
      Object.entries(STEAM_STORE_COOKIES)
        .map(([name, value]) => `${name}=${value}`)
        .join('; '),
    )
  })
})

describe('fetchGameReviewsBoth signal contract（补充契约）', () => {
  it('forwards the abort signal to both review requests', async () => {
    const seen: Array<AbortSignal | undefined> = []
    const transport: HttpTransport = {
      async request<T>(req: HttpRequest, signal?: AbortSignal): Promise<HttpResponse<T>> {
        seen.push(signal)
        void req
        return {
          status: 200,
          headers: {},
          data: JSON.stringify({ response: { query_summary: { total_reviews: 0 } } }) as T,
          url: req.url,
        }
      },
    }
    const { clock } = createFakeClock()
    const { logger } = createCapturingLogger()
    const client = new SteamStoreClient({ transport, clock, logger })

    const controller = new AbortController()
    const reviews = await client.fetchGameReviewsBoth('570', controller.signal)

    expect(seen).toHaveLength(2)
    expect(seen[0]).toBe(controller.signal)
    expect(seen[1]).toBe(controller.signal)
    expect(reviews.all!.text).toBe('暂无评价')
    expect(reviews.schinese!.text).toBe('暂无评价')
  })
})
