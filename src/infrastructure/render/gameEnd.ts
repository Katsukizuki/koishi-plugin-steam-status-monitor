/**
 * 结束游戏通知卡（game_end.py 的 TypeScript 移植）。
 *
 * 星星背景 + 左侧竖版封面 + 圆角头像；玩家名超宽时换行并拉宽画布，
 * 「结束游戏」独占一行；右下角是时长进度条，头像下方显示今日人品。
 */
import { createSurface, drawTextWithStroke, toPng, type Surface } from './canvas.js'
import { fallbackFont, type RenderResources } from './resources.js'
import {
  AVATAR_SIZE,
  COVER_W,
  IMG_H,
  coverWidth,
  drawAvatar,
  drawCover,
  drawDurationBar,
  drawStarBackground,
  fitEndCardPlayerName,
  measureTextWidth,
  renderGradientBg,
  textWrap,
  todayLuck,
} from './gameCardShared.js'
import { join } from 'node:path'

const BG_TOP = [24, 18, 48] as const
const BG_BOTTOM = [8, 8, 16] as const

export interface GameEndInput {
  playerName: string
  avatarPath: string | null
  gameName: string
  coverPath: string | null
  endTimeStr: string
  tipText: string
  durationHours: number
  avatarFramePath?: string | null
  horizontalCoverPath?: string | null
  resources: RenderResources
}

/** `%Y-%m-%d %H:%M` → `%H:%M`；解析失败时取最后 5 个字符。 */
export function endTimeClock(endTimeStr: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(endTimeStr)
  if (match) return `${match[4]}:${match[5]}`
  return endTimeStr ? endTimeStr.slice(-5) : ''
}

export async function renderGameEndSurface(input: GameEndInput): Promise<Surface> {
  const resources = input.resources
  const font = (size: number, bold = false): string =>
    resources.fonts.use(bold ? resources.boldFontPath : resources.regularFontPath, size, bold) ?? fallbackFont(size, bold)
  const titleFont = font(28, true)
  const gameFont = font(22)
  const tipFont = font(16)
  const luckFont = font(14)
  const timeFont = font(8)

  const measure = createSurface(1, 1).ctx
  const width = await coverWidth(input.coverPath, IMG_H, COVER_W)
  const avatarX = width + 24
  const textX = avatarX + AVATAR_SIZE + 20
  const timeStr = endTimeClock(input.endTimeStr)
  const layout = fitEndCardPlayerName(measure, input.playerName, titleFont, textX)
  const canvasWidth = Math.max(layout.width, width)
  const canvas = renderGradientBg(canvasWidth, IMG_H, BG_TOP, BG_BOTTOM)

  await drawStarBackground(canvas, join(resources.imagesDir, '随机散布的小星星767x809xp.png'))
  await drawCover(canvas, input.coverPath, input.horizontalCoverPath ?? null, Math.min(width, canvasWidth), IMG_H)
  await drawAvatar(canvas, input.avatarPath, avatarX, 16, input.avatarFramePath ?? null)

  const luck = `今日人品：${todayLuck(input.playerName)}`
  drawTextWithStroke(canvas.ctx, luck, avatarX, 16 + AVATAR_SIZE + 8, {
    font: luckFont,
    fill: [200, 220, 255, 220],
    strokeWidth: 1,
    strokeFill: [0, 0, 0],
  })

  const timeX = canvasWidth - measureTextWidth(measure, timeStr, timeFont) - 18
  drawTextWithStroke(canvas.ctx, timeStr, timeX, 6, {
    font: timeFont,
    fill: [255, 255, 255, 220],
    strokeWidth: 2,
    strokeFill: [0, 0, 0],
  })

  const titleY = 16
  const titleLineHeight = 30
  for (const [index, line] of layout.lines.entries()) {
    drawTextWithStroke(canvas.ctx, line, textX, titleY + index * titleLineHeight, {
      font: titleFont,
      fill: [180, 160, 255],
      strokeWidth: 2,
      strokeFill: [0, 0, 0],
    })
  }

  const gameY = titleY + layout.lines.length * titleLineHeight + 6
  const gameLines = textWrap(measure, input.gameName, gameFont, canvasWidth - textX - 24).slice(0, 2)
  for (const [index, line] of gameLines.entries()) {
    drawTextWithStroke(canvas.ctx, line, textX, gameY + index * 24, {
      font: gameFont,
      fill: [220, 220, 255],
      strokeWidth: 2,
      strokeFill: [0, 0, 0],
    })
  }

  const barY = IMG_H - 24
  const durationText = input.durationHours < 1 ? `已玩${Math.trunc(input.durationHours * 60)}分钟：` : `已玩${input.durationHours.toFixed(1)}小时：`
  drawTextWithStroke(canvas.ctx, durationText, avatarX, barY - 2, {
    font: tipFont,
    fill: [180, 220, 255, 220],
    strokeWidth: 1,
    strokeFill: [0, 0, 0],
  })
  const barStartX = avatarX + measureTextWidth(measure, durationText, tipFont) + 6
  const barWidth = canvasWidth - barStartX - 18
  if (barWidth > 0) drawDurationBar(canvas.ctx, barStartX, barY + 6, barWidth, 6, input.durationHours, font(12, true))

  drawTextWithStroke(canvas.ctx, input.tipText, avatarX, barY - 16 - 8, {
    font: tipFont,
    fill: [200, 180, 255, 200],
    strokeWidth: 1,
    strokeFill: [0, 0, 0],
  })
  return canvas
}

export async function renderGameEnd(input: GameEndInput): Promise<Buffer> {
  return toPng(await renderGameEndSurface(input))
}
