/**
 * Steam 游戏详情卡（game_detail.py 的 TypeScript 移植）。
 * 左列：标题、双语评价、发行日期、当前价 / 史低 / 第三方、地区差价；
 * 右列：封面、简介、标签、开发商与发行商。
 */
import { pyFixed, pyStr, pyTruthy } from '../../domain/pyCompat.js'
import {
  blend,
  createSurface,
  drawTextWithStroke,
  measureText,
  toPng,
  type Surface,
} from './canvas.js'
import { fallbackFont, type RenderResources } from './resources.js'
import {
  CARD_WIDTH,
  PADDING,
  STEAM_BLUE_SOFT,
  STEAM_BORDER,
  STEAM_CARD,
  STEAM_GREEN_BG,
  STEAM_GREEN_TOP,
  STEAM_MUTED,
  STEAM_PAGE,
  STEAM_STRIKE,
  STEAM_TEXT,
  STEAM_WHITE,
  containImage,
  countryDisplay,
  downloadRenderImage,
  fitFont,
  plainText,
  valueText,
  wrapText,
} from './gameDetailShared.js'
import { reviewColor } from './ownedGame.js'

export { CARD_WIDTH, CARD_HEIGHT, PADDING } from './gameDetailShared.js'
export { countryDisplay, currencySymbol, plainText, valueText, wrapText } from './gameDetailShared.js'

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
const asStrings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

export interface PriceDecisionInput {
  game: Record<string, unknown>
  itadSummary?: Record<string, unknown> | null
  currentPrice?: Record<string, unknown> | null
  historyLow?: Record<string, unknown> | null
}

/** 当前价 / 折扣 / 原价 / 史低的显示决策（对应 render_game_detail_image 顶部逻辑）。 */
export function resolvePriceDisplay(input: PriceDecisionInput): {
  currentText: string
  discountText: string
  regularText: string
  historyText: string
  historyLowCut: unknown
  currency: string
} {
  const game = input.game
  const summary = input.itadSummary ?? {}
  const price = asRecord(game.price_overview)
  const current = input.currentPrice ?? {}
  const history = input.historyLow ?? {}
  const currency = pyStr(summary.currency || price.currency || '')
  const source = current.source
  const decided = source !== null && source !== undefined && source !== ''
  const selected = current.value
  let currentText = '暂无价格'
  let discountText = ''
  let regularText = ''
  if (pyTruthy(game.is_free)) {
    currentText = '免费'
  } else if (decided && selected !== null && selected !== undefined) {
    currentText = valueText(selected, pyStr(current.currency || currency))
    const discount = Number(current.cut || 0)
    discountText = discount ? `-${Math.trunc(discount)}%` : ''
    regularText = discount && current.regular !== null && current.regular !== undefined
      ? valueText(current.regular, pyStr(current.currency || currency))
      : ''
  } else if (decided) {
    currentText = '暂无价格'
  } else if (pyTruthy(price)) {
    currentText = pyStr(price.final_formatted || valueText(Number(price.final ?? 0) / 100, currency))
    const discount = Number(price.discount_percent || 0)
    discountText = discount ? `-${discount}%` : ''
    regularText = discount ? pyStr(price.initial_formatted ?? '') : ''
  }

  const historySource = history.source
  const historyDecided = historySource !== null && historySource !== undefined && historySource !== ''
  let historyValue: unknown
  let historyCurrency = currency
  let historyCut: unknown
  if (historyDecided) {
    historyCurrency = pyStr(history.currency || currency)
    historyValue = history.value
    historyCut = history.cut
  } else if (!decided) {
    historyValue = summary.steam_low
    if (historyValue === null || historyValue === undefined) historyValue = summary.history_low || summary.lowest
    historyCut = summary.steam_low_cut
  } else {
    historyValue = null
    historyCut = null
  }
  return {
    currentText,
    discountText,
    regularText,
    historyText: valueText(historyValue, historyCurrency),
    historyLowCut: historyCut,
    currency,
  }
}

export interface GameDetailInput {
  game: Record<string, unknown>
  itadSummary?: Record<string, unknown> | null
  regionPrices?: Record<string, unknown> | null
  currentPrice?: Record<string, unknown> | null
  historyLow?: Record<string, unknown> | null
  cover?: Surface | null
  resources: RenderResources
}

export async function renderGameDetailSurface(input: GameDetailInput): Promise<Surface> {
  const resources = input.resources
  const game = input.game
  const summary = input.itadSummary ?? {}
  const priceDisplay = resolvePriceDisplay({ game, itadSummary: summary, currentPrice: input.currentPrice, historyLow: input.historyLow })
  const font = (size: number, bold = false): string =>
    resources.fonts.use(bold ? resources.boldFontPath : resources.regularFontPath, size, bold) ?? fallbackFont(size, bold)
  const bodyFont = font(16)
  const smallFont = font(14)
  const priceFont = font(34)
  const tagFont = font(13)
  const miniFont = font(10)
  const measure = createSurface(1, 1).ctx

  const title = pyStr(game.name || '未知游戏')
  const englishTitle = pyStr(game.english_name || game.original_name || '')
  const releaseDate = pyStr(asRecord(game.release_date).date || '未知')
  const genres = Array.isArray(game.genres) ? game.genres.map((item) => pyStr(asRecord(item).description ?? '')).filter(Boolean) : []
  const categories = Array.isArray(game.categories) ? game.categories.map((item) => pyStr(asRecord(item).description ?? '')).filter(Boolean) : []
  const tags = [...new Set([...genres, ...categories])].slice(0, 8)
  const developers = asStrings(game.developers).join('、') || '未知'
  const publishers = asStrings(game.publishers).join('、') || '未知'
  const description = plainText(game.short_description || game.about_the_game)

  const cover = input.cover ?? (await downloadRenderImage(resources, game.header_image || game.image))
  const leftX = PADDING
  const rightX = 344
  const leftWidth = 300
  const rightWidth = 454
  const coverTop = 22
  const coverHeight = cover ? Math.max(1, Math.round(rightWidth * cover.height / cover.width)) : 220
  const descriptionLines = wrapText(measure, description, bodyFont, rightWidth)
  const tagRows: number[] = []
  let tagX = 0
  measure.font = tagFont
  for (const tag of tags) {
    const width = measureText(measure, tag, 13).width + 18
    if (tagX && tagX + width > rightWidth) {
      tagRows.push(tagX)
      tagX = 0
    }
    tagX += width + 6
  }
  if (tags.length) tagRows.push(tagX)
  const tagHeight = tagRows.length * 28

  const regionRows: { label: string; price: number; regular: unknown; currency: string; cut: unknown; isFallback: boolean }[] = []
  for (const [code, raw] of Object.entries(input.regionPrices ?? {})) {
    const region = asRecord(raw)
    if (region.current_price === null || region.current_price === undefined) continue
    const fallback = Boolean(region.is_fallback)
    regionRows.push({
      label: `${countryDisplay(code)}${fallback ? '回退' : ''}`,
      price: Number(region.current_price),
      regular: region.current_regular,
      currency: pyStr(region.currency || priceDisplay.currency),
      cut: region.cut,
      isFallback: fallback,
    })
  }
  const regionHeight = Math.max(86, 26 + regionRows.length * 36 + 16)
  const sectionHeights = [150, 168, regionHeight]
  const sectionGap = 8
  const rightBottom = coverTop + coverHeight + 20 + descriptionLines.length * 24 + 8 + tagHeight + 40 + 46
  const leftBottom = PADDING + sectionHeights.reduce((a, b) => a + b, 0) + 2 * sectionGap
  const height = Math.max(leftBottom + PADDING, rightBottom + PADDING)

  const canvas = createSurface(CARD_WIDTH, height)
  canvas.ctx.fillStyle = `rgb(${STEAM_PAGE[0]},${STEAM_PAGE[1]},${STEAM_PAGE[2]})`
  canvas.ctx.fillRect(0, 0, CARD_WIDTH, height)
  canvas.ctx.fillStyle = `rgb(${STEAM_CARD[0]},${STEAM_CARD[1]},${STEAM_CARD[2]})`
  canvas.ctx.strokeStyle = `rgb(${STEAM_BORDER[0]},${STEAM_BORDER[1]},${STEAM_BORDER[2]})`
  canvas.ctx.lineWidth = 2
  canvas.ctx.beginPath()
  canvas.ctx.roundRect(1, 1, CARD_WIDTH - 2, height - 2, 10)
  canvas.ctx.fill()
  canvas.ctx.stroke()

  const sectionTop = [PADDING, PADDING + sectionHeights[0]! + sectionGap, PADDING + sectionHeights[0]! + sectionGap + sectionHeights[1]! + sectionGap]
  for (const top of sectionTop.slice(1)) {
    canvas.ctx.strokeStyle = `rgb(${STEAM_BORDER[0]},${STEAM_BORDER[1]},${STEAM_BORDER[2]})`
    canvas.ctx.beginPath()
    canvas.ctx.moveTo(leftX, top - sectionGap / 2 + 0.5)
    canvas.ctx.lineTo(leftX + leftWidth, top - sectionGap / 2 + 0.5)
    canvas.ctx.stroke()
  }
  canvas.ctx.fillStyle = 'rgb(28,45,61)'
  canvas.ctx.strokeStyle = `rgb(${STEAM_BORDER[0]},${STEAM_BORDER[1]},${STEAM_BORDER[2]})`
  canvas.ctx.beginPath()
  canvas.ctx.roundRect(leftX, sectionTop[2]!, leftWidth, sectionHeights[2]!, 8)
  canvas.ctx.fill()
  canvas.ctx.stroke()

  const titleFit = fitFont(resources, title, 25, 12, leftWidth - 24, true)
  const titleY = sectionTop[0]! + 12
  drawTextWithStroke(canvas.ctx, title, leftX + 12, titleY, { font: titleFit.font, fill: STEAM_WHITE })
  if (englishTitle && englishTitle !== title) {
    measure.font = titleFit.font
    const titleWidth = measureText(measure, title, titleFit.size).width
    const englishFit = fitFont(resources, englishTitle, 15, 10, Math.max(40, leftWidth - 24 - titleWidth - 10))
    drawTextWithStroke(canvas.ctx, englishTitle, leftX + 12 + titleWidth + 10, titleY + 7, { font: englishFit.font, fill: STEAM_MUTED })
  }
  const reviewAll = asRecord(game.review_all)
  const reviewZh = asRecord(game.review_schinese)
  const drawReview = (y: number, label: string, review: Record<string, unknown>) => {
    const text = pyStr(review.text || '暂无评价')
    const data: string[] = []
    if (review.percent !== null && review.percent !== undefined) data.push(`${review.percent}%`)
    if (review.total !== null && review.total !== undefined && Number(review.total) > 0) data.push(`(${Number(review.total).toLocaleString('en-US')})`)
    drawTextWithStroke(canvas.ctx, label, leftX + 12, y, { font: smallFont, fill: STEAM_MUTED })
    drawTextWithStroke(canvas.ctx, text, leftX + 104, y, { font: bodyFont, fill: reviewColor(text) })
    if (data.length) drawTextWithStroke(canvas.ctx, data.join(' '), leftX + 200, y, { font: smallFont, fill: STEAM_MUTED })
  }
  drawReview(sectionTop[0]! + 70, '全部评测', reviewAll)
  drawReview(sectionTop[0]! + 92, '中文评测', reviewZh)
  drawTextWithStroke(canvas.ctx, '发行日期', leftX + 12, sectionTop[0]! + 128, { font: smallFont, fill: STEAM_MUTED })
  drawTextWithStroke(canvas.ctx, releaseDate, leftX + 80, sectionTop[0]! + 128, { font: smallFont, fill: STEAM_TEXT })

  const discountTag = (x: number, y: number, text: string, small = false): number => {
    if (!text) return 0
    measure.font = tagFont
    const width = Math.max(small ? 38 : 46, measureText(measure, text, 13).width + 14)
    const tagHeight = small ? 24 : 30
    canvas.ctx.fillStyle = `rgb(${STEAM_GREEN_BG[0]},${STEAM_GREEN_BG[1]},${STEAM_GREEN_BG[2]})`
    canvas.ctx.strokeStyle = `rgb(${STEAM_GREEN_TOP[0]},${STEAM_GREEN_TOP[1]},${STEAM_GREEN_TOP[2]})`
    canvas.ctx.beginPath()
    canvas.ctx.roundRect(x, y, width, tagHeight, 3)
    canvas.ctx.fill()
    canvas.ctx.stroke()
    canvas.ctx.font = tagFont
    canvas.ctx.fillStyle = 'rgb(210,243,76)'
    canvas.ctx.textAlign = 'center'
    canvas.ctx.textBaseline = 'middle'
    canvas.ctx.fillText(text, x + width / 2, y + tagHeight / 2)
    return width
  }

  const current = input.currentPrice ?? {}
  const priceY = sectionTop[1]! + 18
  drawTextWithStroke(canvas.ctx, priceDisplay.currentText, leftX + 12, priceY, { font: priceFont, fill: STEAM_WHITE })
  if (pyTruthy(current.is_fallback)) {
    const actual = countryDisplay(current.actual_region)
    const requested = countryDisplay(current.requested_region)
    const note = actual && requested ? `${requested}不可购买，价格来自${actual}回退` : actual ? `价格来自${actual}回退` : '价格来自回退区'
    drawTextWithStroke(canvas.ctx, note, leftX + 12, priceY + 40, { font: miniFont, fill: [255, 178, 44] })
  }
  measure.font = priceFont
  let cursor = leftX + 12 + measureText(measure, priceDisplay.currentText, 34).width + 10
  cursor += discountTag(cursor, priceY + 8, priceDisplay.discountText)
  if (priceDisplay.regularText) {
    drawTextWithStroke(canvas.ctx, priceDisplay.regularText, cursor + 10, priceY + 14, { font: smallFont, fill: STEAM_STRIKE })
    measure.font = smallFont
    const width = measureText(measure, priceDisplay.regularText, 14).width
    canvas.ctx.strokeStyle = `rgb(${STEAM_STRIKE[0]},${STEAM_STRIKE[1]},${STEAM_STRIKE[2]})`
    canvas.ctx.beginPath()
    canvas.ctx.moveTo(cursor + 10, priceY + 22)
    canvas.ctx.lineTo(cursor + 10 + width, priceY + 22)
    canvas.ctx.stroke()
  }
  drawTextWithStroke(canvas.ctx, '史低', leftX + 12, sectionTop[1]! + 102, { font: smallFont, fill: STEAM_MUTED })
  drawTextWithStroke(canvas.ctx, priceDisplay.historyText, leftX + 56, sectionTop[1]! + 102, { font: smallFont, fill: STEAM_TEXT })
  if (pyTruthy(priceDisplay.historyLowCut)) {
    measure.font = smallFont
    const x = leftX + 56 + measureText(measure, priceDisplay.historyText, 14).width + 10
    discountTag(x, sectionTop[1]! + 94, `-${Math.trunc(Number(priceDisplay.historyLowCut))}%`, true)
  }
  if (pyTruthy(summary.cdk_shop) && summary.cdk_amount !== null && summary.cdk_amount !== undefined) {
    const y = sectionTop[1]! + 124
    const pricePart = valueText(summary.cdk_amount, priceDisplay.currency)
    drawTextWithStroke(canvas.ctx, '其它', leftX + 12, y, { font: smallFont, fill: STEAM_MUTED })
    drawTextWithStroke(canvas.ctx, pricePart, leftX + 56, y, { font: smallFont, fill: STEAM_TEXT })
    measure.font = smallFont
    let x = leftX + 56 + measureText(measure, pricePart, 14).width + 10
    if (pyTruthy(summary.cdk_cut)) x += discountTag(x, y - 2, `-${Math.trunc(Number(summary.cdk_cut))}%`, true)
    drawTextWithStroke(canvas.ctx, `(${summary.cdk_shop})`, x + 10, y + 2, { font: miniFont, fill: STEAM_MUTED })
  }

  for (const [index, row] of regionRows.entries()) {
    const y = sectionTop[2]! + 22 + index * 36
    let x = leftX + 12
    drawTextWithStroke(canvas.ctx, row.label, x, y, { font: tagFont, fill: STEAM_BLUE_SOFT })
    measure.font = tagFont
    x += measureText(measure, row.label, 13).width + 12
    const priceText = valueText(row.price, row.currency)
    drawTextWithStroke(canvas.ctx, priceText, x, y, { font: smallFont, fill: STEAM_WHITE })
    measure.font = smallFont
    x += measureText(measure, priceText, 14).width + 10
    if (pyTruthy(row.cut)) {
      x += discountTag(x, y - 4, `-${Math.trunc(Number(row.cut))}%`, true)
      x += 8
    }
    if (pyTruthy(row.cut) && pyTruthy(row.regular)) {
      const regular = valueText(row.regular, row.currency)
      drawTextWithStroke(canvas.ctx, regular, x, y + 1, { font: smallFont, fill: STEAM_STRIKE })
      measure.font = smallFont
      const width = measureText(measure, regular, 14).width
      canvas.ctx.strokeStyle = `rgb(${STEAM_STRIKE[0]},${STEAM_STRIKE[1]},${STEAM_STRIKE[2]})`
      canvas.ctx.beginPath()
      canvas.ctx.moveTo(x, y + 11)
      canvas.ctx.lineTo(x + width, y + 11)
      canvas.ctx.stroke()
    }
  }
  if (regionRows.length >= 2) {
    const prices = regionRows.map((row) => row.price)
    const cheapest = Math.min(...prices)
    const expensive = Math.max(...prices)
    if (cheapest && expensive > cheapest) {
      const row = regionRows[prices.indexOf(expensive)]!
      const diff = expensive - cheapest
      const percent = (diff / cheapest) * 100
      drawTextWithStroke(
        canvas.ctx,
        `${row.label}更贵，多花${pyFixed(diff, 2)}元呢！(+${pyFixed(percent, 2)}%)`,
        leftX + 12,
        sectionTop[2]! + regionHeight - 24,
        { font: smallFont, fill: [255, 178, 44] },
      )
    }
  }

  canvas.ctx.fillStyle = 'rgb(31,48,65)'
  canvas.ctx.fillRect(rightX, coverTop, rightWidth, coverHeight)
  if (cover) blend(canvas, containImage(cover, rightWidth, coverHeight), rightX, coverTop)
  else {
    canvas.ctx.font = titleFit.font
    canvas.ctx.fillStyle = `rgb(${STEAM_BLUE_SOFT[0]},${STEAM_BLUE_SOFT[1]},${STEAM_BLUE_SOFT[2]})`
    canvas.ctx.textAlign = 'center'
    canvas.ctx.textBaseline = 'middle'
    canvas.ctx.fillText('STEAM', rightX + rightWidth / 2, coverTop + coverHeight / 2)
  }
  canvas.ctx.strokeStyle = `rgb(${STEAM_BORDER[0]},${STEAM_BORDER[1]},${STEAM_BORDER[2]})`
  canvas.ctx.strokeRect(rightX + 0.5, coverTop + 0.5, rightWidth - 1, coverHeight - 1)

  let y = coverTop + coverHeight + 20
  for (const line of descriptionLines) {
    drawTextWithStroke(canvas.ctx, line, rightX, y, { font: bodyFont, fill: STEAM_TEXT })
    y += 24
  }
  y += 8
  let x = rightX
  for (const tag of tags) {
    measure.font = tagFont
    const width = measureText(measure, tag, 13).width + 18
    if (x + width > rightX + rightWidth) {
      x = rightX
      y += 28
    }
    canvas.ctx.fillStyle = 'rgb(31,54,72)'
    canvas.ctx.strokeStyle = 'rgb(55,91,116)'
    canvas.ctx.beginPath()
    canvas.ctx.roundRect(x, y, width, 23, 3)
    canvas.ctx.fill()
    canvas.ctx.stroke()
    canvas.ctx.font = tagFont
    canvas.ctx.fillStyle = `rgb(${STEAM_BLUE_SOFT[0]},${STEAM_BLUE_SOFT[1]},${STEAM_BLUE_SOFT[2]})`
    canvas.ctx.textAlign = 'center'
    canvas.ctx.textBaseline = 'middle'
    canvas.ctx.fillText(tag, x + width / 2, y + 11.5)
    x += width + 6
  }
  y += 40
  drawTextWithStroke(canvas.ctx, `开发商：${developers}`, rightX, y, { font: smallFont, fill: STEAM_MUTED })
  y += 23
  drawTextWithStroke(canvas.ctx, `发行商：${publishers}`, rightX, y, { font: smallFont, fill: STEAM_MUTED })
  return canvas
}

export async function renderGameDetail(input: GameDetailInput): Promise<Buffer> {
  return toPng(await renderGameDetailSurface(input))
}
