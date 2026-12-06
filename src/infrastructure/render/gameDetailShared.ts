import type { SKRSContext2D } from '@napi-rs/canvas'
/**
 * 游戏详情卡与新入库卡共用的常量、文本和图片工具（对应 game_detail.py 顶部 helpers）。
 */
import { pyFixed, pyStr, pyTruthy } from '../../domain/pyCompat.js'
import { htmlUnescape } from '../itad/html.js'
import { blend, createSurface, measureText, type RGB, type Surface } from './canvas.js'
import type { RenderResources } from './resources.js'

export const CARD_WIDTH = 820
export const CARD_HEIGHT = 560
export const PADDING = 22

export const STEAM_PAGE: RGB = [27, 40, 56]
export const STEAM_CARD: RGB = [22, 32, 45]
export const STEAM_BORDER: RGB = [42, 71, 94]
export const STEAM_BLUE: RGB = [102, 192, 244]
export const STEAM_BLUE_SOFT: RGB = [172, 219, 245]
export const STEAM_TEXT: RGB = [199, 213, 224]
export const STEAM_WHITE: RGB = [255, 255, 255]
export const STEAM_MUTED: RGB = [143, 152, 160]
export const STEAM_STRIKE: RGB = [115, 136, 149]
export const STEAM_GREEN: RGB = [164, 208, 7]
export const STEAM_GREEN_BG: RGB = [76, 107, 34]
export const STEAM_GREEN_TOP: RGB = [92, 126, 16]

export const CURRENCY_SYMBOL: Readonly<Record<string, string>> = {
  CNY: '¥', USD: '$', EUR: '€', GBP: '£', JPY: '¥', KRW: '₩', RUB: '₽', UAH: '₴', TRY: '₺', PLN: 'zł',
  BRL: 'R$', INR: '₹', HKD: 'HK$', TWD: 'NT$', SGD: 'S$',
}
export const COUNTRY_LABEL: Readonly<Record<string, string>> = {
  CN: '国区', RU: '俄区', UA: '乌区', US: '美区', JP: '日区', KR: '韩区', TR: '土区', GB: '英区', DE: '德区',
  PL: '波区', HK: '港区', TW: '台区', MO: '澳区', SG: '新区',
}

/** 去掉商店简介里的 HTML，保留换行并折叠空白。 */
export function plainText(value: unknown): string {
  let text = pyStr(value ?? '')
  text = text.replace(/<img[^>]*>/gi, '')
  text = text.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
  text = text.replace(/<br\s*\/?>/gi, '\n')
  text = text.replace(/<[^>]+>/g, '')
  return htmlUnescape(text).replace(/\s+/g, ' ').trim()
}

/** 逐字符换行；max_lines 超出时截断并在末行加省略号。 */
export function wrapText(
  ctx: SKRSContext2D,
  value: unknown,
  font: string,
  maxWidth: number,
  maxLines?: number,
): string[] {
  const text = pyStr(value || '暂无简介')
  const lines: string[] = []
  let current = ''
  ctx.save()
  ctx.font = font
  for (const char of text) {
    const candidate = current + char
    if (current && measureText(ctx, candidate, Number.parseFloat(font)).width > maxWidth) {
      lines.push(current)
      current = char
    } else current = candidate
  }
  ctx.restore()
  if (current) lines.push(current)
  if (maxLines && lines.length > maxLines) {
    lines.length = maxLines
    let last = lines[lines.length - 1]!
    while (last && measureText(ctx, `${last}…`, Number.parseFloat(font)).width > maxWidth) {
      last = Array.from(last).slice(0, -1).join('')
    }
    lines[lines.length - 1] = `${last || '暂无简介'}…`
  }
  return lines.length ? lines : ['暂无简介']
}

/** 在指定宽度内选一个能放下的字号。 */
export function fitFont(
  resources: RenderResources,
  value: unknown,
  maxSize: number,
  minSize: number,
  maxWidth: number,
  bold = false,
): { font: string; size: number } {
  const ctx = createSurface(1, 1).ctx
  const text = pyStr(value ?? '')
  for (let size = maxSize; size >= minSize; size--) {
    const font = resources.fonts.use(bold ? resources.boldFontPath : resources.regularFontPath, size, bold) ?? `${bold ? 700 : 400} ${size}px sans-serif`
    ctx.font = font
    if (measureText(ctx, text, size).width <= maxWidth) return { font, size }
  }
  const size = minSize
  return {
    font: resources.fonts.use(bold ? resources.boldFontPath : resources.regularFontPath, size, bold) ?? `${bold ? 700 : 400} ${size}px sans-serif`,
    size,
  }
}

export const currencySymbol = (currency: unknown): string => CURRENCY_SYMBOL[pyStr(currency ?? '').toUpperCase()] ?? ''
export const countryDisplay = (code: unknown): string => {
  const upper = pyStr(code ?? '').toUpperCase()
  return COUNTRY_LABEL[upper] ?? upper
}

export function valueText(value: unknown, currency = '', symbol = true): string {
  if (value === null || value === undefined) return '暂无'
  if (typeof value === 'string') return value
  const amount = typeof value === 'number' ? pyFixed(value, 12).replace(/\.?0+$/, '') : pyStr(value)
  const prefix = symbol ? currencySymbol(currency) : ''
  return prefix ? `${prefix}${amount}` : `${amount} ${currency}`.trim()
}

/** ImageOps.contain：完整显示图片，居中留边。 */
export function containImage(image: Surface, width: number, height: number): Surface {
  const scale = Math.min(width / image.width, height / image.height)
  const w = Math.max(1, Math.round(image.width * scale))
  const h = Math.max(1, Math.round(image.height * scale))
  const resized = createSurface(w, h)
  resized.ctx.imageSmoothingEnabled = true
  resized.ctx.imageSmoothingQuality = 'high'
  resized.ctx.drawImage(image.canvas, 0, 0, w, h)
  const result = createSurface(width, height)
  blend(result, resized, Math.trunc((width - w) / 2), Math.trunc((height - h) / 2))
  return result
}

/** 远程图片下载；失败返回 null，由卡片决定占位或忽略。 */
export async function downloadRenderImage(resources: RenderResources, url: unknown): Promise<Surface | null> {
  if (!pyTruthy(url) || !resources.imageDownloader) return null
  try {
    return await resources.imageDownloader(pyStr(url))
  } catch {
    return null
  }
}
