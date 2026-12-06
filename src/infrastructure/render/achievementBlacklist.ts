import type { SKRSContext2D } from '@napi-rs/canvas'
/**
 * 成就黑名单表格卡（achievement_blacklist.py 的 TypeScript 移植）。
 * 固定单栏，宽度恒定，高度随条目数线性增长。
 */
import { pyInt, pyStr, pyTruthy } from '../../domain/pyCompat.js'
import { createSurface, drawTextWithStroke, measureText, toPng, type RGB, type Surface } from './canvas.js'
import { fallbackFont, type RenderResources } from './resources.js'

export const BG_COLOR: RGB = [24, 32, 44]
export const TABLE_BG: RGB = [30, 37, 48]
export const HEADER_BG: RGB = [44, 62, 80]
export const ROW_ALT_BG: RGB = [34, 42, 54]
export const BORDER_COLOR: RGB = [52, 62, 76]
export const TITLE_COLOR: RGB = [232, 238, 245]
export const TEXT_COLOR: RGB = [216, 223, 232]
export const MUTED_COLOR: RGB = [143, 152, 160]
export const APPID_COLOR: RGB = [102, 192, 244]

export const REASON_COLORS: Readonly<Record<string, RGB>> = {
  no_stats: [102, 192, 244],
  fetch_failed_10x: [237, 159, 39],
  manual: [164, 208, 7],
  legacy: [143, 152, 160],
}
export const REASON_LABELS: Readonly<Record<string, string>> = {
  no_stats: '无成就统计',
  fetch_failed_10x: '当天失败10次',
  manual: '手动添加',
  legacy: '历史遗留',
}

export const PADDING = 24
export const ROW_HEIGHT = 32
export const HEADER_HEIGHT = 34
export const TITLE_HEIGHT = 58
export const FOOTER_HEIGHT = 44
export const COLUMNS = [46, 116, 300, 132, 100] as const
export const TABLE_WIDTH = COLUMNS.reduce((sum, width) => sum + width, 0)
export const HEADERS = ['#', 'AppID', '游戏名', '加入时间', '原因'] as const

export interface BlacklistEntryMeta {
  game_name?: unknown
  added_at?: unknown
  reason?: unknown
  source?: unknown
  [key: string]: unknown
}

export type BlacklistEntry = readonly [string | number, BlacklistEntryMeta]

/** 按像素宽度截断，超出时加省略号。 */
export function fitText(ctx: SKRSContext2D, text: unknown, font: string, maxWidth: number): string {
  let value = pyStr(text ?? '')
  if (measureText(ctx, value, Number.parseFloat(font)).width <= maxWidth) return value
  const chars = Array.from(value)
  while (chars.length && measureText(ctx, `${chars.join('')}…`, Number.parseFloat(font)).width > maxWidth) chars.pop()
  return chars.length ? `${chars.join('')}…` : '…'
}

export function reasonLabel(reason: unknown): string {
  const key = pyStr(reason ?? '')
  return REASON_LABELS[key] ?? (key || '未知')
}

export function reasonColor(reason: unknown): RGB {
  return REASON_COLORS[pyStr(reason ?? '')] ?? MUTED_COLOR
}

export function formatTime(stamp: unknown): { text: string; unknown: boolean } {
  const value = pyInt(pyTruthy(stamp) ? stamp : 0) ?? 0
  if (value <= 0) return { text: '时间未知', unknown: true }
  const date = new Date(value * 1000)
  if (!Number.isFinite(date.getTime())) return { text: '时间未知', unknown: true }
  const pad = (part: number): string => String(part).padStart(2, '0')
  return {
    text: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`,
    unknown: false,
  }
}

export function cleanName(name: unknown): string {
  const text = pyStr(name ?? '').trim().replace(/\n/g, ' ').replace(/\|/g, '／')
  return text || '名称未知'
}

function fillRect(ctx: SKRSContext2D, x: number, y: number, width: number, height: number, color: RGB): void {
  ctx.fillStyle = `rgb(${color[0]},${color[1]},${color[2]})`
  ctx.fillRect(x, y, width, height)
}

function drawTable(
  surface: Surface,
  entries: readonly BlacklistEntry[],
  startIndex: number,
  originX: number,
  originY: number,
  fonts: { header: string; cell: string; small: string },
): number {
  const ctx = surface.ctx
  let y = originY
  fillRect(ctx, originX, y, TABLE_WIDTH, HEADER_HEIGHT, HEADER_BG)
  let x = originX
  for (const [index, title] of HEADERS.entries()) {
    const width = COLUMNS[index]!
    const titleWidth = measureText(ctx, title, Number.parseFloat(fonts.header)).width
    const offset = index === 0 ? Math.trunc((width - titleWidth) / 2) : 10
    drawTextWithStroke(ctx, title, x + offset, y + 9, { font: fonts.header, fill: TITLE_COLOR })
    x += width
  }
  y += HEADER_HEIGHT

  for (const [rowIndex, [appid, meta]] of entries.entries()) {
    fillRect(ctx, originX, y, TABLE_WIDTH, ROW_HEIGHT, rowIndex % 2 ? ROW_ALT_BG : TABLE_BG)
    const added = formatTime(meta.added_at)
    const name = fitText(ctx, cleanName(meta.game_name), fonts.cell, COLUMNS[2] - 20)
    const reason = fitText(ctx, reasonLabel(meta.reason), fonts.cell, COLUMNS[4] - 20)
    x = originX
    const no = String(startIndex + rowIndex)
    const noWidth = measureText(ctx, no, Number.parseFloat(fonts.small)).width
    drawTextWithStroke(ctx, no, x + Math.trunc((COLUMNS[0] - noWidth) / 2), y + 9, { font: fonts.small, fill: MUTED_COLOR })
    x += COLUMNS[0]
    drawTextWithStroke(ctx, pyStr(appid), x + 10, y + 7, { font: fonts.cell, fill: APPID_COLOR })
    x += COLUMNS[1]
    drawTextWithStroke(ctx, name, x + 10, y + 7, { font: fonts.cell, fill: TEXT_COLOR })
    x += COLUMNS[2]
    drawTextWithStroke(ctx, added.text, x + 10, y + 9, { font: fonts.small, fill: added.unknown ? MUTED_COLOR : TEXT_COLOR })
    x += COLUMNS[3]
    drawTextWithStroke(ctx, reason, x + 10, y + 7, { font: fonts.cell, fill: reasonColor(meta.reason) })
    y += ROW_HEIGHT
  }

  ctx.strokeStyle = `rgb(${BORDER_COLOR[0]},${BORDER_COLOR[1]},${BORDER_COLOR[2]})`
  ctx.lineWidth = 1
  for (let index = 0; index <= entries.length; index++) {
    const lineY = originY + HEADER_HEIGHT + index * ROW_HEIGHT + 0.5
    ctx.beginPath()
    ctx.moveTo(originX, lineY)
    ctx.lineTo(originX + TABLE_WIDTH, lineY)
    ctx.stroke()
  }
  ctx.strokeRect(originX + 0.5, originY + 0.5, TABLE_WIDTH - 1, y - originY - 1)
  return y
}

/** 渲染成就黑名单表格，返回 PNG Buffer。 */
export function renderAchievementBlacklistImage(
  entries: readonly BlacklistEntry[],
  titleSuffix = '',
  resources: RenderResources,
): Buffer {
  const rows = entries.length
  const tableHeight = HEADER_HEIGHT + rows * ROW_HEIGHT
  const width = TABLE_WIDTH + PADDING * 2
  const height = TITLE_HEIGHT + tableHeight + FOOTER_HEIGHT + PADDING
  const surface = createSurface(width, height)
  fillRect(surface.ctx, 0, 0, width, height, BG_COLOR)
  const font = (size: number, bold: boolean): string =>
    resources.fonts.use(bold ? resources.boldFontPath : resources.regularFontPath, size, bold) ?? fallbackFont(size, bold)
  const titleFont = font(22, true)
  const headerFont = font(15, true)
  const cellFont = font(15, false)
  const smallFont = font(12, false)
  const ctx = surface.ctx

  const countText = `共 ${entries.length} 条`
  drawTextWithStroke(ctx, '成就黑名单', PADDING, 16, { font: titleFont, fill: TITLE_COLOR })
  const countWidth = measureText(ctx, countText, 15).width
  drawTextWithStroke(ctx, countText, width - PADDING - countWidth, 24, { font: headerFont, fill: MUTED_COLOR })
  if (titleSuffix) {
    const suffixWidth = measureText(ctx, titleSuffix, 12).width
    drawTextWithStroke(ctx, titleSuffix, width - PADDING - countWidth - suffixWidth - 12, 26, {
      font: smallFont,
      fill: MUTED_COLOR,
    })
  }

  drawTable(surface, entries, 1, PADDING, TITLE_HEIGHT, { header: headerFont, cell: cellFont, small: smallFont })
  drawTextWithStroke(ctx, '删除：/steam achievement_blacklist del <AppID>　清空：del all', PADDING, height - FOOTER_HEIGHT + 10, {
    font: smallFont,
    fill: MUTED_COLOR,
  })
  return toPng(surface)
}
