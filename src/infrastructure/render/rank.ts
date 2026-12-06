import type { SKRSContext2D } from '@napi-rs/canvas'
/**
 * 排行榜图片（rank.py 的 TypeScript 移植）。
 * 实色卡片、金/银/铜边框、Top15 游戏明细、分段彩色进度条；最多展示 25 位玩家。
 */
import { pyFixed, pyRound } from '../../domain/pyCompat.js'
import {
  applyMask,
  blend,
  createSurface,
  drawTextWithStroke,
  loadLocalImage,
  measureText,
  roundedMask,
  toPng,
  type RGB,
  type Surface,
} from './canvas.js'
import { fallbackFont, type RenderResources } from './resources.js'
import { renderGradientBg } from './gameCardShared.js'

export const BG_TOP: RGB = [44, 62, 80]
export const BG_BOTTOM: RGB = [24, 32, 44]
export const CARD_BG: RGB = [38, 44, 56]
export const CARD_RADIUS = 12
export const CARD_MARGIN = 18
export const CARD_GAP = 12
export const CARD_HEIGHT = 190
export const WIDTH = 680
export const RANK_BORDER: Readonly<Record<number, RGB>> = { 1: [255, 215, 0], 2: [192, 192, 192], 3: [205, 127, 50] }
export const RANK_BORDER_DEFAULT: RGB = [58, 90, 120]
export const SEGMENT_COLORS: readonly RGB[] = [
  [102, 192, 244], [164, 208, 7], [237, 159, 39], [175, 119, 221], [212, 83, 126], [94, 202, 165], [240, 153, 123], [136, 170, 255],
]
export const SEGMENT_COLOR_OTHER: RGB = [100, 110, 120]
export const MAX_GAMES_PER_PLAYER = 15
export const OTHER_GAME_NAME = '其他'
export const RANK_TEXT_COLOR: Readonly<Record<number, RGB>> = { 1: [255, 215, 0], 2: [192, 192, 192], 3: [205, 127, 50] }
export const RANK_TEXT_DEFAULT: RGB = [143, 152, 160]
export const AVATAR_SIZE = 72
export const COVER_W = 150
export const COVER_H = 70
export const MAX_PLAYERS = 25
export const TABLE_LEFT = 150
export const TABLE_TOP = 72
export const TABLE_ROW_H = 20
export const TIME_COL_W = 70

export interface RankGameInput {
  name?: unknown
  minutes?: unknown
  gameid?: unknown
}
export interface DisplayGame {
  name: string
  minutes: number
  gameid: string
  color: RGB
  isOther: boolean
}
export interface RankPlayerInput {
  sid: string
  name: string
  totalMinutes: number
  avatarUrl?: string | null
  avatar?: Surface | null
  avatarFrame?: Surface | null
  topGameId?: string | null
  cover?: Surface | null
  games: readonly RankGameInput[]
}
export interface RankSegment {
  name: string
  minutes: number
  x0: number
  x1: number
  width: number
}

export function formatHours(minutes: number): string {
  const hours = minutes / 60
  return hours >= 1 ? `${pyFixed(hours, 1)}h` : `${Math.trunc(minutes)}min`
}

export function truncateText(ctx: SKRSContext2D, text: unknown, font: string, maxWidth: number): string {
  let value = Array.isArray(text) ? (text.length ? text[0] : '') : text
  value = value === null || value === undefined ? '' : String(value)
  if (measureText(ctx, value, Number.parseFloat(font)).width <= maxWidth) return value
  const chars = Array.from(value)
  for (let length = chars.length - 1; length > 0; length--) {
    const candidate = `${chars.slice(0, length).join('')}…`
    if (measureText(ctx, candidate, Number.parseFloat(font)).width <= maxWidth) return candidate
  }
  return '…'
}

/** 最大余数法分配像素，保证每项非负且总和恰为 fillW。 */
export function splitSegmentWidths(minutes: readonly number[], fillWidth: number): number[] {
  const count = minutes.length
  if (count === 0 || fillWidth <= 0) return new Array<number>(count).fill(0)
  const values = minutes.map((value) => (Number.isFinite(value) && value >= 0 ? value : 0))
  const total = values.reduce((sum, value) => sum + value, 0)
  if (total <= 0) return new Array<number>(count).fill(0)
  const raw = values.map((value) => (fillWidth * value) / total)
  const widths = raw.map((value) => Math.trunc(value))
  const remainder = fillWidth - widths.reduce((sum, value) => sum + value, 0)
  if (remainder > 0) {
    const order = values.map((_, index) => index).sort((a, b) => -(raw[a]! - widths[a]!) || a - b)
    for (const index of order.slice(0, remainder)) widths[index]!++
  }
  return widths
}

export function prepareDisplayGames(games: readonly RankGameInput[], limit = MAX_GAMES_PER_PLAYER): DisplayGame[] {
  const normalized: { name: unknown; minutes: number; gameid: unknown; order: number }[] = []
  for (const [index, game] of games.entries()) {
    if (!game || typeof game !== 'object') continue
    const minutes = Number(game.minutes || 0)
    if (!Number.isFinite(minutes) || minutes <= 0) continue
    normalized.push({ name: game.name || '未知游戏', minutes, gameid: game.gameid ?? '', order: index })
  }
  normalized.sort((a, b) => b.minutes - a.minutes || a.order - b.order)
  const items = normalized.slice(0, limit)
  const hidden = normalized.slice(limit)
  if (hidden.length) {
    items.push({ name: `${OTHER_GAME_NAME}（${hidden.length} 款）`, minutes: hidden.reduce((sum, item) => sum + item.minutes, 0), gameid: '', order: limit })
  }
  return items.map((item, position) => ({
    name: String(item.name),
    minutes: item.minutes,
    gameid: String(item.gameid ?? ''),
    color: position === items.length - 1 && hidden.length ? SEGMENT_COLOR_OTHER : SEGMENT_COLORS[position % SEGMENT_COLORS.length]!,
    isOther: position === items.length - 1 && hidden.length > 0,
  }))
}

export function drawSegmentBar(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  games: readonly { name?: unknown; minutes?: unknown }[],
  colors: readonly RGB[],
  maxTotal?: number | null,
): { fillWidth: number; total: number; segments: RankSegment[] } {
  if (width <= 0 || height <= 0 || games.length === 0) return { fillWidth: 0, total: 0, segments: [] }
  const minutes = games.map((game) => {
    const value = Number(game?.minutes || 0)
    return Number.isFinite(value) && value >= 0 ? value : 0
  })
  const total = minutes.reduce((sum, value) => sum + value, 0)
  if (total <= 0) return { fillWidth: 0, total, segments: [] }
  let baseline = Number(maxTotal || 0)
  if (!Number.isFinite(baseline) || baseline <= 0) baseline = total
  const fillWidth = Math.min(Math.trunc(width), Math.max(0, Math.trunc(width * Math.min(total / baseline, 1))))
  if (fillWidth <= 0) return { fillWidth: 0, total, segments: [] }
  const widths = splitSegmentWidths(minutes, fillWidth)
  let cursor = x
  const segments: RankSegment[] = []
  for (const [index, segmentWidth] of widths.entries()) {
    const color = colors[index % colors.length] ?? SEGMENT_COLOR_OTHER
    if (segmentWidth > 0) {
      ctx.fillStyle = `rgb(${color[0]},${color[1]},${color[2]})`
      ctx.beginPath()
      ctx.roundRect(cursor, y, segmentWidth, height, Math.min(Math.max(0, Math.trunc(height / 2)), Math.trunc(segmentWidth / 2)))
      ctx.fill()
    }
    segments.push({ name: String(games[index]?.name ?? ''), minutes: minutes[index]!, x0: cursor, x1: cursor + segmentWidth, width: segmentWidth })
    cursor += segmentWidth
  }
  return { fillWidth, total, segments }
}

export interface RankRenderInput {
  rankData: readonly RankPlayerInput[]
  periodLabel: string
  resources: RenderResources
  now?: Date
}

export async function renderRankSurface(input: RankRenderInput): Promise<Surface> {
  const resources = input.resources
  const font = (size: number, bold = false): string =>
    resources.fonts.use(bold ? resources.boldFontPath : resources.regularFontPath, size, bold) ?? fallbackFont(size, bold)
  const titleFont = font(28, true)
  const subtitleFont = font(14)
  const rankFont = font(26, true)
  const nameFont = font(20, true)
  const timeFont = font(16)
  const gameFont = font(14)
  const smallFont = font(11)
  const pctFont = font(13)
  const measure = createSurface(1, 1).ctx
  const rankData = input.rankData.slice(0, MAX_PLAYERS)
  const n = rankData.length
  const now = input.now ?? new Date()

  if (n === 0) {
    const canvas = renderGradientBg(WIDTH, 200, BG_TOP, BG_BOTTOM)
    const title = `${input.periodLabel}游戏时长排行榜`
    measure.font = titleFont
    const titleWidth = measureText(measure, title, 28).width
    drawTextWithStroke(canvas.ctx, title, Math.trunc((WIDTH - titleWidth) / 2), 40, { font: titleFont, fill: [255, 255, 255] })
    canvas.ctx.font = subtitleFont
    canvas.ctx.fillStyle = 'rgb(143,152,160)'
    canvas.ctx.textAlign = 'center'
    canvas.ctx.textBaseline = 'top'
    canvas.ctx.fillText('暂无游玩记录', WIDTH / 2, 90)
    return canvas
  }

  const prepared = rankData.map((player) => prepareDisplayGames(player.games))
  const headerHeight = 80
  const cardAreaTop = headerHeight + CARD_MARGIN
  const totalMinutes = rankData.reduce((sum, player) => sum + player.totalMinutes, 0)
  const maxTotal = rankData[0]?.totalMinutes ?? 0
  const cardHeights = prepared.map((games) => (games.length <= 1 ? 155 : games.length === 2 ? 170 : Math.max(CARD_HEIGHT, TABLE_TOP + games.length * TABLE_ROW_H + 38)))
  const totalCardsHeight = cardHeights.reduce((sum, value) => sum + value, 0) + Math.max(0, n - 1) * CARD_GAP
  const height = cardAreaTop + totalCardsHeight + 30
  const offsets = [cardAreaTop]
  for (const cardHeight of cardHeights.slice(0, -1)) offsets.push(offsets[offsets.length - 1]! + cardHeight + CARD_GAP)
  const canvas = renderGradientBg(WIDTH, height, BG_TOP, BG_BOTTOM)

  const title = `${input.periodLabel}游戏时长排行榜`
  measure.font = titleFont
  const titleWidth = measureText(measure, title, 28).width
  drawTextWithStroke(canvas.ctx, title, Math.trunc((WIDTH - titleWidth) / 2), 14, { font: titleFont, fill: [255, 255, 255] })
  const today = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')}`
  const subtitle = `${today} · 共 ${n} 位玩家 · 合计 ${formatHours(totalMinutes)}`
  measure.font = subtitleFont
  const subtitleWidth = measureText(measure, subtitle, 14).width
  drawTextWithStroke(canvas.ctx, subtitle, Math.trunc((WIDTH - subtitleWidth) / 2), 50, { font: subtitleFont, fill: RANK_TEXT_DEFAULT })

  for (const [index, player] of rankData.entries()) {
    const rank = index + 1
    const cx = CARD_MARGIN
    const cy = offsets[index]!
    const cw = WIDTH - 2 * CARD_MARGIN
    const ch = cardHeights[index]!
    const border = RANK_BORDER[rank] ?? RANK_BORDER_DEFAULT
    canvas.ctx.fillStyle = `rgb(${CARD_BG[0]},${CARD_BG[1]},${CARD_BG[2]})`
    canvas.ctx.strokeStyle = `rgb(${border[0]},${border[1]},${border[2]})`
    canvas.ctx.lineWidth = rank <= 3 ? 2 : 1
    canvas.ctx.beginPath()
    canvas.ctx.roundRect(cx, cy, cw, ch, CARD_RADIUS)
    canvas.ctx.fill()
    canvas.ctx.stroke()
    const rankColor = RANK_TEXT_COLOR[rank] ?? RANK_TEXT_DEFAULT
    drawTextWithStroke(canvas.ctx, `#${rank}`, cx + 16, cy + 18, { font: rankFont, fill: rankColor })

    const avatarX = cx + 60
    const avatarY = cy + 14
    if (player.avatar) {
      const avatar = createSurface(AVATAR_SIZE, AVATAR_SIZE)
      avatar.ctx.drawImage(player.avatar.canvas, 0, 0, AVATAR_SIZE, AVATAR_SIZE)
      blend(canvas, applyMask(avatar, roundedMask(AVATAR_SIZE, AVATAR_SIZE, 12).canvas), avatarX, avatarY)
    } else {
      canvas.ctx.fillStyle = 'rgb(60,70,85)'
      canvas.ctx.beginPath()
      canvas.ctx.roundRect(avatarX, avatarY, AVATAR_SIZE, AVATAR_SIZE, 12)
      canvas.ctx.fill()
    }
    if (player.avatarFrame) {
      const size = AVATAR_SIZE + 12
      const frame = createSurface(size, size)
      frame.ctx.drawImage(player.avatarFrame.canvas, 0, 0, size, size)
      blend(canvas, frame, avatarX - Math.trunc((size - AVATAR_SIZE) / 2), avatarY - Math.trunc((size - AVATAR_SIZE) / 2))
    }

    const nameX = cx + TABLE_LEFT
    const playerName = truncateText(measure, player.name, nameFont, 200)
    drawTextWithStroke(canvas.ctx, playerName, nameX, cy + 16, { font: nameFont, fill: [255, 255, 255] })
    drawTextWithStroke(canvas.ctx, `总时长 ${formatHours(player.totalMinutes)}`, nameX, cy + 44, { font: timeFont, fill: [255, 200, 60] })

    const coverX = cx + cw - COVER_W - 16
    const coverY = cy + 14
    if (player.cover) {
      const cover = createSurface(COVER_W, COVER_H)
      cover.ctx.drawImage(player.cover.canvas, 0, 0, COVER_W, COVER_H)
      blend(canvas, applyMask(cover, roundedMask(COVER_W, COVER_H, 6).canvas), coverX, coverY)
    } else {
      canvas.ctx.fillStyle = 'rgb(40,50,65)'
      canvas.ctx.beginPath()
      canvas.ctx.roundRect(coverX, coverY, COVER_W, COVER_H, 6)
      canvas.ctx.fill()
      drawTextWithStroke(canvas.ctx, 'No Cover', coverX + 40, coverY + 28, { font: smallFont, fill: [100, 110, 120] })
    }

    const games = prepared[index]!
    const tableLeft = cx + TABLE_LEFT
    const tableRight = coverX - 16
    const nameMaxWidth = tableRight - tableLeft - TIME_COL_W - 8
    for (const [rowIndex, game] of games.entries()) {
      const rowY = cy + TABLE_TOP + rowIndex * TABLE_ROW_H
      const name = truncateText(measure, game.name, gameFont, nameMaxWidth)
      drawTextWithStroke(canvas.ctx, name, tableLeft, rowY, { font: gameFont, fill: game.color })
      const time = formatHours(game.minutes)
      measure.font = gameFont
      const timeWidth = measureText(measure, time, 14).width
      drawTextWithStroke(canvas.ctx, time, tableRight - timeWidth, rowY, { font: gameFont, fill: game.color })
    }

    const barY = cy + ch - 20
    const barX = tableLeft
    const barWidth = tableRight - tableLeft
    const barHeight = 7
    canvas.ctx.fillStyle = 'rgb(50,55,65)'
    canvas.ctx.beginPath()
    canvas.ctx.roundRect(barX, barY, barWidth, barHeight, Math.trunc(barHeight / 2))
    canvas.ctx.fill()
    const { fillWidth } = drawSegmentBar(canvas.ctx, barX, barY, barWidth, barHeight, games, games.map((game) => game.color), maxTotal)
    if (maxTotal > 0) {
      const pct = `${pyRound((player.totalMinutes / maxTotal) * 100)}%`
      drawTextWithStroke(canvas.ctx, pct, barX + fillWidth + 8, barY - 2, { font: pctFont, fill: [180, 190, 200] })
    }
  }
  return canvas
}

export async function renderRankImage(input: RankRenderInput): Promise<Buffer> {
  return toPng(await renderRankSurface(input))
}

/** 从本地路径加载头像框（排行视图的缓存命中路径）。 */
export async function loadOptionalImage(path: string | null | undefined): Promise<Surface | null> {
  const image = await loadLocalImage(path)
  if (!image) return null
  const surface = createSurface(image.width, image.height)
  surface.ctx.drawImage(image, 0, 0)
  return surface
}
