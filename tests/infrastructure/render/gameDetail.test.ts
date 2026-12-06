import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FontBook, createSurface } from '../../../src/infrastructure/render/canvas.js'
import type { RenderResources } from '../../../src/infrastructure/render/resources.js'
import { renderGameDetail, renderGameDetailSurface, resolvePriceDisplay } from '../../../src/infrastructure/render/gameDetail.js'
import { countryDisplay, currencySymbol, plainText, valueText, wrapText } from '../../../src/infrastructure/render/gameDetailShared.js'
import { silentLogger } from '../../../src/infrastructure/logging/logger.js'

function resources(overrides: Partial<RenderResources> = {}): RenderResources {
  const regular = 'C:/Windows/Fonts/msyh.ttc'
  const bold = 'C:/Windows/Fonts/msyhbd.ttc'
  return {
    fonts: new FontBook(),
    regularFontPath: existsSync(regular) ? regular : null,
    boldFontPath: existsSync(bold) ? bold : null,
    dataDir: '.',
    imagesDir: resolve('assets/images'),
    logger: silentLogger,
    ...overrides,
  }
}

const pngSize = (data: Buffer): [number, number] => [data.readUInt32BE(16), data.readUInt32BE(20)]

const GAME = {
  name: 'Counter-Strike 2',
  english_name: 'Counter-Strike 2',
  short_description: '<p>A</p>'.repeat(100),
  header_image: 'https://cdn/header.jpg',
  genres: [{ description: '动作' }, { description: '免费' }],
  categories: [{ description: '多人' }],
  developers: ['Valve'],
  publishers: ['Valve'],
  release_date: { date: '2023-09-28' },
  review_all: { text: '特别好评', percent: 92, total: 12345 },
  review_schinese: { text: '好评如潮', percent: 96, total: 321 },
  is_free: true,
}

describe('resolvePriceDisplay', () => {
  it('shows free games without a price or discount', () => {
    expect(resolvePriceDisplay({ game: { is_free: true, price_overview: { final: 100 } } })).toMatchObject({
      currentText: '免费',
      discountText: '',
      regularText: '',
    })
  })

  it('falls back to the Steam price overview when no provider decision exists', () => {
    const result = resolvePriceDisplay({
      game: { price_overview: { final: 29800, initial: 39800, discount_percent: 25, final_formatted: '¥298.00', initial_formatted: '¥398.00', currency: 'CNY' } },
    })
    expect(result.currentText).toBe('¥298.00')
    expect(result.discountText).toBe('-25%')
    expect(result.regularText).toBe('¥398.00')
  })

  it('uses the selected provider price and its own currency', () => {
    const result = resolvePriceDisplay({
      game: { price_overview: { final: 29800, currency: 'CNY' } },
      currentPrice: { source: 'itad', value: 9.99, regular: 19.99, cut: 50, currency: 'USD' },
    })
    expect(result.currentText).toBe('$9.99')
    expect(result.discountText).toBe('-50%')
    expect(result.regularText).toBe('$19.99')
  })

  it('shows no price when the provider explicitly decided there is none', () => {
    expect(
      resolvePriceDisplay({ game: { price_overview: { final: 100 } }, currentPrice: { source: 'steam', value: null } }).currentText,
    ).toBe('暂无价格')
  })

  it('uses the ITAD history low only when the current price was not provider-decided', () => {
    const summary = { steam_low: 21.6, history_low: 20, lowest: 18, steam_low_cut: 90, currency: 'CNY' }
    expect(resolvePriceDisplay({ game: {}, itadSummary: summary }).historyText).toBe('¥21.6')
    expect(resolvePriceDisplay({ game: {}, itadSummary: summary, currentPrice: { source: 'steam', value: 30 } }).historyText).toBe('暂无')
    expect(
      resolvePriceDisplay({ game: {}, itadSummary: summary, currentPrice: { source: 'steam', value: 30 }, historyLow: { source: 'itad', value: 17.5, currency: 'USD', cut: 70 } }).historyText,
    ).toBe('$17.5')
  })
})

describe('game detail rendering', () => {
  it('renders an 820px-wide card with cover, reviews, tags and price sections', async () => {
    const cover = createSurface(460, 215)
    cover.ctx.fillStyle = '#234'
    cover.ctx.fillRect(0, 0, 460, 215)
    const data = await renderGameDetail({
      game: GAME,
      cover,
      regionPrices: {
        CN: { current_price: 198, current_regular: 298, currency: 'CNY', cut: 33 },
        HK: { current_price: 88, current_regular: 100, currency: 'HKD', cut: 12, is_fallback: true },
      },
      resources: resources(),
    })
    const [width, height] = pngSize(data)
    expect(width).toBe(820)
    expect(height).toBeGreaterThanOrEqual(464)
  })

  it('degrades to placeholders without a cover or store data', async () => {
    const data = await renderGameDetail({ game: { name: '未知游戏' }, resources: resources() })
    expect(pngSize(data)[0]).toBe(820)
    expect(pngSize(data)[1]).toBeGreaterThanOrEqual(464)
  })

  it('uses the injected image downloader for the header image', async () => {
    const cover = createSurface(460, 215)
    const data = await renderGameDetail({
      game: GAME,
      resources: resources({ imageDownloader: async () => cover }),
    })
    expect(pngSize(data)[0]).toBe(820)
  })

  it('keeps rendering when the image downloader fails', async () => {
    const data = await renderGameDetail({
      game: GAME,
      resources: resources({ imageDownloader: async () => { throw new Error('down') } }),
    })
    expect(pngSize(data)[0]).toBe(820)
  })

  it('renders long descriptions and titles without crashing', async () => {
    const image = await renderGameDetailSurface({
      game: { ...GAME, name: '超长游戏名称'.repeat(50), short_description: '很长的一段商店简介。'.repeat(500) },
      resources: resources(),
    })
    expect(image.width).toBe(820)
    expect(image.height).toBeGreaterThanOrEqual(464)
  })
})

describe('game detail helpers', () => {
  it('formats currencies, countries and values', () => {
    expect(currencySymbol('usd')).toBe('$')
    expect(currencySymbol('xxx')).toBe('')
    expect(countryDisplay('cn')).toBe('国区')
    expect(countryDisplay('xx')).toBe('XX')
    expect(valueText(null)).toBe('暂无')
    expect(valueText(12.5, 'USD')).toBe('$12.5')
    expect(valueText(12.5, 'USD', false)).toBe('12.5 USD')
    expect(valueText('custom')).toBe('custom')
  })

  it('strips HTML and wraps text with a maximum line count', () => {
    expect(plainText('<img src="x"><script>bad</script><br>Hello <b>world</b>')).toBe('Hello world')
    const ctx = createSurface(1, 1).ctx
    ctx.font = '20px sans-serif'
    const lines = wrapText(ctx, '超'.repeat(100), ctx.font, 80, 3)
    expect(lines).toHaveLength(3)
    expect(lines[2]!.endsWith('…')).toBe(true)
    expect(wrapText(ctx, '', ctx.font, 80)).toEqual(['暂无简介'])
  })
})
