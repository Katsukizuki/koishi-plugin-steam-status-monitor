/**
 * 价格纯工具的测试（ported from tests/unit/test_price_search.py 的 PriceQueryExtractionTests、
 * tests/unit/test_store_region_fallback.py 的 StoreRegionCandidateTests / StoreRegionLockedHintTests、
 * tests/unit/test_price_currency_contract.py 的 SummaryCurrencyContractTests）。
 *
 * 断言值与原 Python 测试逐条一致；extractPriceQuery 的期望值里保留了原始空格。
 */
import { describe, expect, it } from 'vitest'
import {
  convert,
  extractPriceQuery,
  extractSteamAppid,
  isStoreRegionLocked,
  storeRegionCandidates,
  summaryToCurrency,
} from '../../../src/domain/price/price.js'

describe('extractPriceQuery (ported from test_price_search.py)', () => {
  it('strips full steam price command (ported from test_strips_full_steam_price_command)', () => {
    expect(extractPriceQuery('/steam price being a dik', 'price')).toBe('being a dik')
    expect(extractPriceQuery('steam price being a dik', 'price')).toBe('being a dik')
    expect(extractPriceQuery('/steam px being a dik', 'px')).toBe('being a dik')
  })

  it('keeps already stripped query (ported from test_keeps_already_stripped_query)', () => {
    expect(extractPriceQuery('being a dik', 'price')).toBe('being a dik')
    expect(extractPriceQuery('price being a dik', 'price')).toBe('being a dik')
  })
})

describe('storeRegionCandidates (ported from test_store_region_fallback.py)', () => {
  it('CN then HK TW JP US (ported from test_cn_then_hk_tw_jp_us)', () => {
    expect(storeRegionCandidates('CN')).toEqual(['CN', 'HK', 'TW', 'JP', 'US'])
  })

  it('preferred HK is not duplicated (ported from test_preferred_hk_is_not_duplicated)', () => {
    expect(storeRegionCandidates('HK')).toEqual(['HK', 'TW', 'JP', 'US'])
  })
})

describe('isStoreRegionLocked (ported from test_store_region_fallback.py)', () => {
  it('locked when preferred missing and fallback used (ported from test_locked_when_preferred_missing_and_fallback_used)', () => {
    expect(isStoreRegionLocked('CN', 'HK', { HK: { current_price: 249 } })).toBe(true)
  })

  it('not locked when preferred has price (ported from test_not_locked_when_preferred_has_price)', () => {
    expect(isStoreRegionLocked('CN', 'CN', { CN: { current_price: 128 } })).toBe(false)
  })

  it('not locked without any store hit (ported from test_not_locked_without_any_store_hit)', () => {
    expect(isStoreRegionLocked('CN', null, {})).toBe(false)
  })
})

describe('summaryToCurrency (ported from test_price_currency_contract.py)', () => {
  it('converts each source currency once (ported from test_converts_each_source_currency_once)', () => {
    const summary = {
      currency: 'CNY',
      current_price: 100,
      current_regular: 100,
      steam_low: 10,
      steam_low_currency: 'USD',
      history_low: 20,
      history_low_currency: 'HKD',
      cdk_amount: 10,
      cdk_currency: 'USD',
    }
    const converted = summaryToCurrency(summary, 'CNY')
    expect(converted.current_price).toBe(100)
    expect(converted.steam_low).toBe(67.25)
    expect(converted.steam_low_currency).toBe('CNY')
    // history_low 使用独立 HKD 来源：20 * 0.8576 = 17.15
    expect(converted.history_low).toBe(17.15)
    expect(converted.history_low_currency).toBe('CNY')
    expect(converted.cdk_amount).toBe(67.25)
    expect(converted.cdk_currency).toBe('CNY')
    // 原摘要不被修改：cdk_currency 仍是 USD
    expect(summary.cdk_currency).toBe('USD')
  })

  it('unknown source currency keeps value and currency (ported from test_unknown_source_currency_keeps_value_and_currency)', () => {
    const converted = summaryToCurrency({ cdk_amount: 10, cdk_currency: 'XXX' }, 'CNY')
    expect(converted.cdk_amount).toBe(10)
    expect(converted.cdk_currency).toBe('XXX')
  })
})

describe('convert / extractSteamAppid（补充契约，原实现在同一模块）', () => {
  it('converts through CNY and passes through unknown or non-numeric amounts', () => {
    // 汇率是“1 单位外币折合多少 CNY”：外币 → CNY → 目标币种
    expect(convert(10, 'USD', 'CNY')).toBe(67.25)
    expect(convert(67.25, 'CNY', 'USD', { CNY: 1.0, USD: 6.7254 })).toBe(10)
    expect(convert(10, 'USD', 'XXX')).toBe(10)
    expect(convert('abc', 'USD', 'CNY')).toBe('abc')
    expect(convert(10, 'USD', '')).toBe(10)
    expect(convert(10, 'USD', 'USD')).toBe(10)
    expect(convert(null, 'USD', 'CNY')).toBe(null)
  })

  it('extracts the appid from store links only', () => {
    expect(extractSteamAppid('https://store.steampowered.com/app/412020/_/')).toBe('412020')
    expect(extractSteamAppid('https://steampowered.com/app/412020')).toBe('412020')
    expect(extractSteamAppid('ELDEN RING')).toBe(null)
    expect(extractSteamAppid('')).toBe(null)
  })
})
