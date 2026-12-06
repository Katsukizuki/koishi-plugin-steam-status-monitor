/**
 * 开局 / 结束通知卡共用的绘制工具（对应 game_start.py 与 game_end.py 里的重复实现）。
 */
import type { SKRSContext2D } from '@napi-rs/canvas'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import { pyFixed, pyRound, pyTruthy } from '../../domain/pyCompat.js'
import {
  applyMask,
  blend,
  coverResize,
  cssColor,
  drawTextWithStroke,
  loadLocalImage,
  measureText,
  roundedMask,
  scaleAlpha,
  verticalGradientTrunc,
  type RGB,
  type Surface,
} from './canvas.js'

export const IMG_W = 512
export const IMG_H = 192
export const AVATAR_SIZE = 80
export const COVER_W = 80
export const COVER_H = 120
export const MAX_NAME_LINE_W = 360
export const MIN_NAME_LINE_W = 220
export const END_TITLE_SUFFIX = '结束游戏'

export function renderGradientBg(width: number, height: number, top: RGB, bottom: RGB): Surface {
  return verticalGradientTrunc(width, height, top, bottom)
}

/** 逐字符测量并换行（对应 text_wrap）。 */
export function textWrap(ctx: SKRSContext2D, text: string, font: string, maxWidth: number): string[] {
  if (!text) return ['']
  const lines: string[] = []
  let line = ''
  ctx.save()
  ctx.font = font
  for (const char of text) {
    const candidate = line + char
    if (measureText(ctx, candidate, Number.parseFloat(font)).width <= maxWidth) line = candidate
    else {
      lines.push(line)
      line = char
    }
  }
  ctx.restore()
  if (line) lines.push(line)
  return lines
}

export function measureTextWidth(ctx: SKRSContext2D, text: string, font: string): number {
  ctx.save()
  ctx.font = font
  const width = measureText(ctx, text || '', Number.parseFloat(font)).width
  ctx.restore()
  return width
}

/** 估算中文字符长度（1 中文 = 2 英文）。 */
export function getChineseLength(text: string): number {
  let length = 0
  for (const char of text) length += '\u4e00' <= char && char <= '\u9fff' ? 1 : 0.5
  return Math.trunc(length + 0.5)
}

/** 游戏名后方补全角空格，渲染满 10 个中文字符宽度。 */
export function padGameName(gameName: string, minCnLen = 10): string {
  const padLen = Math.max(0, minCnLen - getChineseLength(gameName))
  return `${gameName}${'　'.repeat(padLen)}   `
}

/** 结束卡的玩家名布局：名字超宽时换行，「结束游戏」独占一行，画布按内容拉宽。 */
export function fitEndCardPlayerName(
  ctx: SKRSContext2D,
  playerName: string,
  font: string,
  textX: number,
  defaultWidth = IMG_W,
): { lines: string[]; width: number } {
  const name = playerName || ''
  const nameWidth = measureTextWidth(ctx, name, font)
  const nameLineWidth = Math.min(Math.max(nameWidth, MIN_NAME_LINE_W), MAX_NAME_LINE_W)
  const lines = [...textWrap(ctx, name, font, MAX_NAME_LINE_W), END_TITLE_SUFFIX]
  const contentWidth = Math.max(nameLineWidth, measureTextWidth(ctx, END_TITLE_SUFFIX, font))
  return { lines, width: Math.max(defaultWidth, textX + contentWidth + 24) }
}

/** 读取封面尺寸；失败时回退到默认宽度。 */
export async function coverWidth(path: string | null, height = IMG_H, fallback = COVER_W): Promise<number> {
  if (!path || !existsSync(path)) return fallback
  const image = await loadLocalImage(path)
  if (!image) return fallback
  return Math.trunc(image.width * (height / image.height))
}

/** 左侧竖版封面：按高度等比缩放，不裁切；missingcover 时叠加横版封面。 */
export async function drawCover(
  canvas: Surface,
  path: string | null,
  horizontalPath: string | null,
  width: number,
  height = IMG_H,
): Promise<void> {
  if (!path || !existsSync(path)) return
  const image = await loadLocalImage(path)
  if (!image) return
  const resized = coverResize(image, width, height)
  if (width > canvas.width) {
    blend(canvas, resized, 0, 0)
    return
  }
  blend(canvas, resized, 0, 0)
  if (basename(path) === 'missingcover.jpg' && horizontalPath && existsSync(horizontalPath)) {
    const horizontal = await loadLocalImage(horizontalPath)
    if (!horizontal) return
    const scaledHeight = Math.trunc(horizontal.height * (width / horizontal.width))
    const cover = coverResize(horizontal, width, scaledHeight)
    blend(canvas, cover, 0, Math.trunc((height - scaledHeight) / 2))
  }
}

/** 圆角头像 + 可选头像框。 */
export async function drawAvatar(
  canvas: Surface,
  path: string | null,
  x: number,
  y: number,
  framePath: string | null,
  size = AVATAR_SIZE,
): Promise<void> {
  if (!path || !existsSync(path)) return
  const avatar = await loadLocalImage(path)
  if (!avatar) return
  const resized = coverResize(avatar, size, size)
  blend(canvas, applyMask(resized, roundedMask(size, size, Math.trunc(size / 5)).canvas), x, y)
  if (framePath && existsSync(framePath)) {
    const frame = await loadLocalImage(framePath)
    if (!frame) return
    const frameSize = size + 12
    const offset = Math.trunc((frameSize - size) / 2)
    blend(canvas, coverResize(frame, frameSize, frameSize), x - offset, y - offset)
  }
}

/** 今日人品：每个玩家每天固定（MD5(玩家名_日期) % 101）。 */
export function todayLuck(playerName: string, now = new Date()): number {
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const digest = createHash('md5').update(`${playerName}_${day}`, 'utf8').digest('hex')
  return Number.parseInt(digest, 16) % 101
}

/** 结束卡的时长进度条：1/3/5/7/9/12 小时分段，超过 12 小时显示彩虹条与 MAX。 */
export function drawDurationBar(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  durationHours: number,
  font: string,
): void {
  const pad = 1
  ctx.save()
  ctx.fillStyle = `rgba(0,0,0,${180 / 255})`
  ctx.beginPath()
  ctx.roundRect(x - pad, y - pad, width + pad * 2, height + pad * 2, Math.trunc((height + pad) / 2))
  ctx.fill()
  ctx.strokeStyle = 'rgba(0,0,0,1)'
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.roundRect(x, y, width, height, Math.trunc(height / 2))
  ctx.stroke()
  ctx.strokeStyle = 'rgba(255,255,255,220/255)'
  ctx.beginPath()
  ctx.roundRect(x - 2, y - 2, width + 4, height + 4, Math.trunc((height + 4) / 2))
  ctx.stroke()

  const colors: RGB[] = [[80, 200, 120], [255, 220, 80], [255, 160, 80], [255, 80, 80], [200, 80, 160], [120, 80, 200]]
  const limits = [1, 3, 5, 7, 9, 12]
  const starts = [0, ...limits.slice(0, -1)]
  const labels = [null, '2X', '3X', '4X', '5X', '6X']
  if (durationHours > 12) {
    for (let offset = 0; offset < width; offset++) {
      const hue = (offset / Math.max(width - 1, 1)) * 360
      ctx.fillStyle = `hsl(${hue}, 80%, 50%)`
      ctx.fillRect(x + offset, y, 1, height)
    }
    drawTextWithStroke(ctx, 'MAX', x + width / 2 - measureTextWidth(ctx, 'MAX', font) / 2, y + height / 2 - 10, {
      font,
      fill: [255, 255, 255],
      strokeWidth: 2,
      strokeFill: [0, 0, 0, 180],
    })
  } else {
    for (const [index, start] of starts.entries()) {
      const end = limits[index]!
      const value = Math.min(Math.max(durationHours - start, 0), end - start)
      const segmentWidth = Math.trunc(width * (value / (end - start)))
      if (segmentWidth <= 0) continue
      ctx.fillStyle = cssColor(colors[index]!)
      ctx.beginPath()
      ctx.roundRect(x, y, segmentWidth, height, Math.trunc(height / 2))
      ctx.fill()
    }
    for (const [index, start] of starts.entries()) {
      const label = labels[index]
      if (!label || durationHours <= start) continue
      drawTextWithStroke(
        ctx,
        label,
        x + width / 2 - measureTextWidth(ctx, label, font) / 2,
        y + height / 2 - 10,
        { font, fill: colors[index]!, strokeWidth: 2, strokeFill: [0, 0, 0, 180] },
      )
    }
  }
  ctx.restore()
}

/** 结束卡的星星背景：按高度缩放，透明度 30%，横向平铺。 */
export async function drawStarBackground(canvas: Surface, starPath: string): Promise<void> {
  if (!existsSync(starPath)) return
  const stars = await loadLocalImage(starPath)
  if (!stars) return
  const width = Math.trunc(stars.width * (IMG_H / stars.height))
  const tile = scaleAlpha(coverResize(stars, width, IMG_H), 0.3)
  for (let x = 0; x < canvas.width; x += width) blend(canvas, tile, x, 0)
}

/** 文本格式化的公共helpers。 */
export const formatHours = (hours: number): string => pyFixed(hours, 1)
export const formatMinutes = (hours: number): string => String(Math.trunc(hours * 60))
export const isPositive = (value: unknown): boolean => pyTruthy(value)
export const round1 = (value: number): number => Number(pyFixed(value, 1))
export { pyRound }
