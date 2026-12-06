import { join } from 'node:path'
/**
 * 成就通知卡（achievement_monitor.py 中 render_achievement_image 的 TypeScript 移植）。
 * 圆角卡片、成就图标、自动换行、全球解锁率进度条；低于 10% 时加淡金色描边与发光。
 */
import { pyFixed, pyFloat, pyStr, pyTruthy } from '../../domain/pyCompat.js'
import {
  applyMask,
  blend,
  createSurface,
  drawTextWithStroke,
  loadLocalImage,
  measureText,
  roundedMask,
  toPng,
  type Surface,
} from './canvas.js'
import { fallbackFont, type RenderResources } from './resources.js'
import { textWrap } from './gameCardShared.js'

export interface AchievementDetail {
  name?: unknown
  description?: unknown
  percent?: unknown
  game_name?: unknown
  game?: unknown
  icon?: unknown
  icon_gray?: unknown
  [key: string]: unknown
}

export interface AchievementCardInput {
  achievementDetails: Readonly<Record<string, AchievementDetail>>
  newAchievements: Iterable<string>
  playerName?: string
  unlockedSet?: ReadonlySet<string> | null
  icons?: ReadonlyMap<string, Surface | null>
  resources: RenderResources
  now?: Date
}

const WIDTH = 420
const PADDING_H = 18
const PADDING_V = 18
const CARD_GAP = 14
const CARD_RADIUS = 9
const ICON_SIZE = 64
const ICON_MARGIN_RIGHT = 16
const TEXT_MARGIN_TOP = 10
const MAX_TEXT_WIDTH = WIDTH - PADDING_H * 2 - ICON_SIZE - ICON_MARGIN_RIGHT - 18

export function achievementPercent(value: unknown): { text: string; number: number } {
  const parsed = value === null || value === undefined ? null : pyFloat(value)
  return parsed === null ? { text: '未知', number: 0 } : { text: `${pyFixed(parsed, 1)}%`, number: parsed }
}

/** 成就图标下载：原地址 → steamcdn-a 换 cdn.akamai → 灰图 → 内置默认头像。 */
export async function fetchAchievementIcon(
  detail: AchievementDetail,
  resources: RenderResources,
): Promise<Surface | null> {
  const candidates: string[] = []
  const icon = pyStr(detail.icon ?? '')
  if (icon) candidates.push(icon)
  const alt = icon.replace('steamcdn-a.akamaihd.net', 'cdn.akamai.steamstatic.com')
  if (alt && !candidates.includes(alt)) candidates.push(alt)
  const gray = pyStr(detail.icon_gray ?? '')
  if (gray && !candidates.includes(gray)) candidates.push(gray)
  for (const url of candidates) {
    const image = resources.imageDownloader ? await resources.imageDownloader(url).catch(() => null) : null
    if (image) return applyMask(image, roundedMask(ICON_SIZE, ICON_SIZE, 12).canvas)
  }
  const fallback = await loadLocalImage(join(resources.imagesDir, 'unknown_avatar.jpg'))
  if (!fallback) return null
  const surface = createSurface(ICON_SIZE, ICON_SIZE)
  surface.ctx.drawImage(fallback, 0, 0, ICON_SIZE, ICON_SIZE)
  return applyMask(surface, roundedMask(ICON_SIZE, ICON_SIZE, 12).canvas)
}

export async function renderAchievementCardSurface(input: AchievementCardInput): Promise<Surface> {
  const resources = input.resources
  const font = (size: number, bold = false): string =>
    resources.fonts.use(bold ? resources.boldFontPath : resources.regularFontPath, size, bold) ?? fallbackFont(size, bold)
  const titleFont = font(20, true)
  const gameFont = font(15)
  const nameFont = font(16, true)
  const descFont = font(13)
  const percentFont = font(12)
  const gameSmallFont = font(12)
  const timeFont = font(10)
  const measure = createSurface(1, 1).ctx

  const unlocked = input.unlockedSet?.size ?? 0
  const total = Object.keys(input.achievementDetails).length
  const progressPercent = total ? Math.trunc((unlocked / total) * 100) : 0
  const title = `${input.playerName ?? ''} 解锁新成就`
  let gameName = ''
  for (const detail of Object.values(input.achievementDetails)) {
    if (detail && pyTruthy(detail.name)) {
      gameName = pyStr(detail.game_name || detail.game || '')
      break
    }
  }
  if (!gameName) gameName = '未知游戏'
  const now = input.now ?? new Date()
  const nowText = `${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`

  measure.font = titleFont
  const titleHeight = measureText(measure, title, 20).lineHeight
  measure.font = gameSmallFont
  const gameHeight = measureText(measure, gameName, 12).lineHeight
  measure.font = timeFont
  const timeWidth = measureText(measure, nowText, 10).width
  const timeHeight = measureText(measure, nowText, 10).lineHeight
  void timeHeight
  const progressBarHeight = 12
  const progressMargin = 8
  const titleGameGap = 8
  const headerHeight = titleHeight + titleGameGap + gameHeight + progressBarHeight + progressMargin * 3

  const names = [...input.newAchievements]
  const cards = names.map((apiName) => {
    const detail = input.achievementDetails[apiName]
    if (!detail) return { apiName, detail: null, height: 80, nameLines: [''], descLines: [''], percent: { text: '未知', number: 0 } }
    const nameLines = textWrap(measure, pyStr(detail.name ?? apiName), nameFont, MAX_TEXT_WIDTH)
    const descLines = textWrap(measure, pyStr(detail.description ?? ''), descFont, MAX_TEXT_WIDTH)
    const percent = achievementPercent(detail.percent)
    const height = Math.max(ICON_SIZE + 24, nameLines.length * 22 + descLines.length * 18 + 60)
    return { apiName, detail, height, nameLines, descLines, percent }
  })
  const totalHeight = Math.trunc(PADDING_V + headerHeight + PADDING_V + cards.reduce((sum, card) => sum + card.height, 0) + CARD_GAP * Math.max(0, cards.length - 1) + PADDING_V)
  const canvas = createSurface(WIDTH, totalHeight)
  canvas.ctx.fillStyle = 'rgb(20,26,33)'
  canvas.ctx.fillRect(0, 0, WIDTH, totalHeight)

  drawTextWithStroke(canvas.ctx, title, PADDING_H, PADDING_V, { font: titleFont, fill: [255, 255, 255] })
  drawTextWithStroke(canvas.ctx, gameName, PADDING_H, PADDING_V + titleHeight + titleGameGap, { font: gameSmallFont, fill: [160, 160, 160] })
  drawTextWithStroke(canvas.ctx, nowText, WIDTH - PADDING_H - timeWidth, PADDING_V, { font: timeFont, fill: [168, 168, 168] })

  const barX = PADDING_H
  const barY = PADDING_V + titleHeight + titleGameGap + gameHeight + progressMargin
  const barWidth = WIDTH - PADDING_H * 2
  canvas.ctx.fillStyle = 'rgba(60,62,70,0.71)'
  canvas.ctx.beginPath()
  canvas.ctx.roundRect(barX, barY, barWidth, progressBarHeight, progressBarHeight / 2)
  canvas.ctx.fill()
  const fillWidth = Math.trunc((barWidth * progressPercent) / 100)
  if (fillWidth > 0) {
    canvas.ctx.fillStyle = 'rgb(26,159,255)'
    canvas.ctx.beginPath()
    canvas.ctx.roundRect(barX, barY, fillWidth, progressBarHeight, progressBarHeight / 2)
    canvas.ctx.fill()
  }
  const progressText = `${unlocked}/${total} (${progressPercent}%)`
  measure.font = percentFont
  const progressTextWidth = measureText(measure, progressText, 12).width
  drawTextWithStroke(canvas.ctx, progressText, barX + barWidth - progressTextWidth - 6, barY - 2, { font: percentFont, fill: [142, 207, 255] })

  let y = PADDING_V + headerHeight + PADDING_V
  for (const card of cards) {
    if (!card.detail) {
      y += card.height + CARD_GAP
      continue
    }
    const cardX = PADDING_H
    const cardY = Math.trunc(y)
    const cardWidth = WIDTH - PADDING_H * 2
    const cardHeight = Math.trunc(card.height)
    const surface = createSurface(cardWidth, cardHeight)
    surface.ctx.fillStyle = 'rgb(35,38,46)'
    surface.ctx.beginPath()
    surface.ctx.roundRect(0, 0, cardWidth, cardHeight, CARD_RADIUS)
    surface.ctx.fill()
    if (card.percent.number < 10) {
      surface.ctx.strokeStyle = 'rgb(255,215,128)'
      surface.ctx.lineWidth = 3
      surface.ctx.beginPath()
      surface.ctx.roundRect(1.5, 1.5, cardWidth - 3, cardHeight - 3, CARD_RADIUS)
      surface.ctx.stroke()
    }
    // 卡片底部进度条
    const bottomBarX = 18
    const bottomBarY = cardHeight - 12 - 8
    surface.ctx.fillStyle = 'rgba(60,62,70,0.71)'
    surface.ctx.beginPath()
    surface.ctx.roundRect(bottomBarX, bottomBarY, cardWidth - 36, 8, 4)
    surface.ctx.fill()
    const bottomFill = Math.trunc((cardWidth - 36) * card.percent.number / 100)
    if (bottomFill > 0) {
      surface.ctx.fillStyle = 'rgb(26,159,255)'
      surface.ctx.beginPath()
      surface.ctx.roundRect(bottomBarX, bottomBarY, bottomFill, 8, 4)
      surface.ctx.fill()
    }
    surface.ctx.fillStyle = 'rgba(38,44,56,0.86)'
    surface.ctx.beginPath()
    surface.ctx.roundRect(0, 0, cardWidth, cardHeight, CARD_RADIUS)
    surface.ctx.fill()
    blend(canvas, surface, cardX, cardY)

    const iconX = cardX + 12
    const iconY = cardY + Math.trunc((cardHeight - ICON_SIZE) / 2)
    const icon = input.icons?.get(card.apiName) ?? null
    if (icon) {
      if (card.percent.number < 10) {
        canvas.ctx.save()
        canvas.ctx.shadowColor = 'rgba(255,220,60,0.75)'
        canvas.ctx.shadowBlur = 14
        blend(canvas, icon, iconX, iconY)
        canvas.ctx.restore()
      } else blend(canvas, icon, iconX, iconY)
    }

    const textX = iconX + ICON_SIZE + ICON_MARGIN_RIGHT
    const textY = cardY + TEXT_MARGIN_TOP
    for (const [index, line] of card.nameLines.entries()) {
      drawTextWithStroke(canvas.ctx, line, textX, textY + index * 22, { font: nameFont, fill: [255, 255, 255] })
    }
    const descY = textY + card.nameLines.length * 22 + 2
    for (const [index, line] of card.descLines.entries()) {
      drawTextWithStroke(canvas.ctx, line, textX, descY + index * 18, { font: descFont, fill: [187, 187, 187] })
    }
    const percentY = descY + card.descLines.length * 18 + 6
    const label = '全球解锁率：'
    measure.font = percentFont
    const labelWidth = measureText(measure, label, 12).width
    const valueText = card.percent.text
    const valueWidth = measureText(measure, valueText, 12).width
    const percentBarX = textX + labelWidth + 4
    const percentBarY = percentY + 4
    const percentBarWidth = cardX + cardWidth - percentBarX - valueWidth - 16
    const percentColor: readonly [number, number, number] = card.percent.number < 10 ? [255, 220, 60] : [142, 207, 255]
    drawTextWithStroke(canvas.ctx, label, textX, percentY, { font: percentFont, fill: percentColor })
    canvas.ctx.fillStyle = 'rgba(60,62,70,0.71)'
    canvas.ctx.beginPath()
    canvas.ctx.roundRect(percentBarX, percentBarY, Math.max(0, percentBarWidth), 10, 5)
    canvas.ctx.fill()
    const percentFill = Math.trunc(Math.max(0, percentBarWidth) * card.percent.number / 100)
    if (percentFill > 0) {
      canvas.ctx.fillStyle = 'rgb(26,159,255)'
      canvas.ctx.beginPath()
      canvas.ctx.roundRect(percentBarX, percentBarY, percentFill, 10, 5)
      canvas.ctx.fill()
    }
    drawTextWithStroke(canvas.ctx, valueText, percentBarX + Math.max(0, percentBarWidth) + 8, percentY, { font: percentFont, fill: percentColor })
    y += card.height + CARD_GAP
  }
  void gameFont
  return canvas
}

export async function renderAchievementCard(input: AchievementCardInput): Promise<Buffer> {
  return toPng(await renderAchievementCardSurface(input))
}
