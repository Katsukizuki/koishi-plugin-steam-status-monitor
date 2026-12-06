/**
 * 开始游戏通知卡（game_start.py 的 TypeScript 移植）。
 *
 * 左侧竖版封面，右侧圆角头像、玩家名、正在玩、游戏名与游戏时长；
 * 右上角叠在线人数，右下角叠 GameId 与版本号。长玩家名自动换行，画布按内容拉宽。
 */
import { pyTruthy } from '../../domain/pyCompat.js'
import {
  createSurface,
  drawTextWithStroke,
  inkTextMetrics,
  measureText,
  toPng,
  type Surface,
} from './canvas.js'
import { fallbackFont, type RenderResources } from './resources.js'
import {
  AVATAR_SIZE,
  COVER_W,
  IMG_H,
  IMG_W,
  coverWidth,
  drawAvatar,
  drawCover,
  padGameName,
  renderGradientBg,
  textWrap,
} from './gameCardShared.js'

const BG_TOP = [49, 80, 66] as const
const BG_BOTTOM = [28, 35, 44] as const
const LINE_HEIGHT = 36
const AVATAR_MARGIN = 24

/** 开始卡的 GameId 选择：优先用显式 appid，否则退回 gameid（对应原 render_game_start 的接线）。 */
export function resolveGameId(appid: unknown, gameid: unknown): string {
  return String(appid || gameid || '').trim()
}

export interface GameStartInput {
  playerName: string
  avatarPath: string | null
  gameName: string
  coverPath: string | null
  playtimeHours?: number | null
  superpower?: string | null
  onlineCount?: number | null
  playtimeUnowned?: boolean
  avatarFramePath?: string | null
  horizontalCoverPath?: string | null
  version?: string | null
  gameId?: string | number | null
  resources: RenderResources
}

/** 生成开始游戏卡，返回最终尺寸的画布。 */
export async function renderGameStartSurface(input: GameStartInput): Promise<Surface> {
  const resources = input.resources
  const font = (size: number, bold = false): string =>
    resources.fonts.use(bold ? resources.boldFontPath : resources.regularFontPath, size, bold) ?? fallbackFont(size, bold)
  const titleFont = font(28, true)
  const gameFont = font(22)
  const smallFont = font(16)
  const onlineFont = font(7)
  const powerTitleFont = font(16)
  const powerFont = font(18)
  const appidFont = font(9, true)
  const versionFont = font(7, true)

  const measure = createSurface(1, 1)
  const ctx = measure.ctx
  const onlineText = input.onlineCount !== null && input.onlineCount !== undefined ? `●玩家人数${input.onlineCount}` : null
  ctx.font = onlineFont
  const onlineWidth = onlineText ? measureText(ctx, onlineText, 7).width + 18 : 0
  ctx.font = titleFont
  const nameWidth = measureText(ctx, input.playerName || '', 28).width
  const nameLineWidth = Math.min(Math.max(nameWidth, 220), 360)

  const width = await coverWidth(input.coverPath, IMG_H, COVER_W)
  const avatarX = width + AVATAR_MARGIN
  const textX = avatarX + AVATAR_SIZE + AVATAR_MARGIN
  const canvasWidth = Math.max(IMG_W, textX + nameLineWidth + AVATAR_MARGIN)
  const canvas = renderGradientBg(canvasWidth, IMG_H, BG_TOP, BG_BOTTOM)
  await drawCover(canvas, input.coverPath, input.horizontalCoverPath ?? null, width, IMG_H)

  const textAreaWidth = canvasWidth - textX - AVATAR_MARGIN
  const playerLines = textWrap(ctx, input.playerName || '', titleFont, 360)
  const gameLines = textWrap(ctx, padGameName(input.gameName), gameFont, textAreaWidth)
  const blockHeight = LINE_HEIGHT * (1 + playerLines.length + gameLines.length) + 10 + 16 + 4
  const textY = Math.max(onlineText ? 15 : 8, Math.trunc((IMG_H - blockHeight) / 2))
  const avatarY = textY + 10
  await drawAvatar(canvas, input.avatarPath, avatarX, avatarY, input.avatarFramePath ?? null)

  if (pyTruthy(input.superpower) && input.avatarPath) {
    const powerX = avatarX + AVATAR_SIZE / 2
    const powerY = avatarY + AVATAR_SIZE + 8
    const title = '今天的超能力'
    ctx.font = powerTitleFont
    const titleWidth = measureText(ctx, title, 16).width
    ctx.font = powerFont
    const abilityWidth = measureText(ctx, input.superpower!, 18).width
    drawTextWithStroke(canvas.ctx, title, powerX - titleWidth / 2, powerY, {
      font: powerTitleFont,
      fill: [255, 255, 255, 128],
    })
    drawTextWithStroke(canvas.ctx, input.superpower!, powerX - abilityWidth / 2, powerY + 20, {
      font: powerFont,
      fill: [120, 180, 255, 128],
    })
  }

  const nameX = textX + 8
  for (const [index, line] of playerLines.entries()) {
    drawTextWithStroke(canvas.ctx, line, nameX, textY + index * LINE_HEIGHT, { font: titleFont, fill: [255, 255, 255] })
  }
  const statusY = textY + playerLines.length * LINE_HEIGHT
  drawTextWithStroke(canvas.ctx, '正在玩', nameX, statusY, { font: gameFont, fill: [200, 255, 200] })
  const gameY = statusY + LINE_HEIGHT
  for (const [index, line] of gameLines.entries()) {
    drawTextWithStroke(canvas.ctx, line, nameX, gameY + index * LINE_HEIGHT, { font: gameFont, fill: [129, 173, 81] })
  }
  if (input.playtimeHours !== null && input.playtimeHours !== undefined) {
    const text = input.playtimeUnowned ? '游戏时间 缺省' : `游戏时间 ${input.playtimeHours} 小时`
    drawTextWithStroke(canvas.ctx, text, textX + 8, gameY + gameLines.length * LINE_HEIGHT + 4, {
      font: smallFont,
      fill: [120, 180, 255],
    })
  }

  const gameIdText = String(input.gameId ?? '').trim()
  const hasGameId = /^\d+$/.test(gameIdText) && gameIdText.replace(/^0+/, '') !== ''
  let appidTop: number | null = null
  if (hasGameId) {
    const text = `GameId:${gameIdText}`
    ctx.font = appidFont
    const metrics = inkTextMetrics(ctx, text)
    const appidY = IMG_H - metrics.height - 4
    appidTop = appidY + metrics.top
    drawTextWithStroke(canvas.ctx, text, canvasWidth - metrics.width - 6, appidY, { font: appidFont, fill: [115, 150, 105] })
  }
  if (onlineText) {
    drawTextWithStroke(canvas.ctx, onlineText, canvasWidth - onlineWidth, 10, {
      font: onlineFont,
      fill: [120, 180, 255, 180],
    })
  }
  if (pyTruthy(input.version)) {
    const text = `v${input.version}`
    ctx.font = versionFont
    const metrics = inkTextMetrics(ctx, text)
    const versionY = appidTop !== null ? appidTop - 4 - metrics.height - metrics.top : IMG_H - metrics.height - 4
    drawTextWithStroke(canvas.ctx, text, canvasWidth - metrics.width - 6, versionY, {
      font: versionFont,
      fill: [115, 150, 105],
    })
  }
  return canvas
}

export async function renderGameStart(input: GameStartInput): Promise<Buffer> {
  return toPng(await renderGameStartSurface(input))
}
