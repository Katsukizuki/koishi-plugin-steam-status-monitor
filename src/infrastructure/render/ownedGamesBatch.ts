/**
 * 游戏库「新入库」合并清单卡（owned_games_batch.py 的 TypeScript 移植）。
 * 每页最多若干行，行高固定，卡片高度只由行数决定；封面失败只降级为占位块。
 */
import { pyStr, pyTruthy } from '../../domain/pyCompat.js'
import {
  applyMask,
  blend,
  createSurface,
  drawTextWithStroke,
  inkTextMetrics,
  measureText,
  roundedMask,
  toPng,
  type Surface,
} from './canvas.js'
import { fallbackFont, type RenderResources } from './resources.js'
import {
  STEAM_BORDER,
  STEAM_CARD,
  STEAM_GREEN_BG,
  STEAM_GREEN_TOP,
  STEAM_MUTED,
  STEAM_PAGE,
  STEAM_WHITE,
  containImage,
  wrapText,
} from './gameDetailShared.js'
import { BADGE_TEXT_COLOR, COVER_PLACEHOLDER, formatTs, openOrNone, type RenderAsset } from './ownedGame.js'

export const BATCH_WIDTH = 820
export const PAD = 22
export const AVATAR_SIZE = 64
export const FRAME_SIZE = 76
export const HEADER_H = 76
export const ROW_H = 64
export const THUMB_W = 110
export const THUMB_H = 52
export const THUMB_X = PAD
export const NAME_X = THUMB_X + THUMB_W + 14
export const NAME_MAX_W = 548
export const NAME_FONT_SIZE = 17
export const META_FONT_SIZE = 12
export const FOOTER_H = 34
export const ROW_GAP = 8
export const DEFAULT_COVER_CONCURRENCY = 4
export const MAX_COVER_CONCURRENCY = 8
export const MIN_CARD_HEIGHT = 200

export interface BatchItem {
  appid?: unknown
  name?: unknown
  [key: string]: unknown
}

export function batchCardHeight(rows: number): number {
  const height = PAD + HEADER_H + 16 + rows * ROW_H + (rows - 1) * ROW_GAP + 12 + FOOTER_H
  return Math.max(height, MIN_CARD_HEIGHT)
}

export const itemRows = (items: readonly unknown[]): number => (items.length ? items.length : 1)

export function coverConcurrency(value: unknown): number {
  const parsed = Math.trunc(Number(value))
  if (!Number.isFinite(parsed)) return DEFAULT_COVER_CONCURRENCY
  return Math.max(1, Math.min(MAX_COVER_CONCURRENCY, parsed || DEFAULT_COVER_CONCURRENCY))
}

export interface OwnedGamesBatchInput {
  playerName: string
  items: readonly BatchItem[]
  page?: number
  pages?: number
  ownedCount?: number
  addedCount?: number
  addedAt?: unknown
  avatar?: RenderAsset
  avatarFrame?: RenderAsset
  covers?: readonly (Surface | null)[]
  startIndex?: number
  version?: string | null
  resources: RenderResources
}

export async function renderOwnedGamesBatchSurface(input: OwnedGamesBatchInput): Promise<Surface> {
  const resources = input.resources
  const entries = input.items.map((item) => (item && typeof item === 'object' ? item : {}))
  const rows = itemRows(entries)
  const height = batchCardHeight(rows)
  const addedValue = Math.trunc(Number(input.addedCount || 0)) || 0
  const ownedValue = Math.trunc(Number(input.ownedCount || 0)) || 0
  const font = (size: number, bold = false): string =>
    resources.fonts.use(bold ? resources.boldFontPath : resources.regularFontPath, size, bold) ?? fallbackFont(size, bold)
  const nameFont = font(22, true)
  const subFont = font(14)
  const badgeFont = font(14)
  const rowFont = font(NAME_FONT_SIZE, true)
  const metaFont = font(META_FONT_SIZE)
  const thumbFont = font(13, true)
  const smallFont = font(11)
  const watermarkFont = font(9)
  const measure = createSurface(1, 1).ctx

  const textX = PAD + AVATAR_SIZE + 16
  const badgeText = `共 ${ownedValue} 款`
  measure.font = badgeFont
  const badgeWidth = measureText(measure, badgeText, 14).width + 20
  const badgeX = BATCH_WIDTH - PAD - badgeWidth
  const badgeY = PAD + 12
  const nameMaxWidth = Math.max(120, badgeX - 14 - textX)
  const nameLines = wrapText(measure, pyStr(input.playerName || 'Steam 玩家'), nameFont, nameMaxWidth, 1)
  const subtitle = `新入库 ${addedValue} 款  ·  游戏库 ${ownedValue} 款`
  const rowsTop = PAD + HEADER_H + 16
  const footerTop = rowsTop + rows * ROW_H + (rows - 1) * ROW_GAP + 12

  const canvas = createSurface(BATCH_WIDTH, height)
  canvas.ctx.fillStyle = `rgb(${STEAM_PAGE[0]},${STEAM_PAGE[1]},${STEAM_PAGE[2]})`
  canvas.ctx.fillRect(0, 0, BATCH_WIDTH, height)
  canvas.ctx.fillStyle = `rgb(${STEAM_CARD[0]},${STEAM_CARD[1]},${STEAM_CARD[2]})`
  canvas.ctx.strokeStyle = `rgb(${STEAM_BORDER[0]},${STEAM_BORDER[1]},${STEAM_BORDER[2]})`
  canvas.ctx.lineWidth = 2
  canvas.ctx.beginPath()
  canvas.ctx.roundRect(1, 1, BATCH_WIDTH - 2, height - 2, 10)
  canvas.ctx.fill()
  canvas.ctx.stroke()

  const avatar = await openOrNone(input.avatar ?? null)
  const frame = await openOrNone(input.avatarFrame ?? null)
  if (avatar) blend(canvas, applyMask(avatar, roundedMask(AVATAR_SIZE, AVATAR_SIZE, Math.trunc(AVATAR_SIZE / 5)).canvas), PAD, PAD)
  if (frame) {
    const resized = createSurface(FRAME_SIZE, FRAME_SIZE)
    resized.ctx.drawImage(frame.canvas, 0, 0, FRAME_SIZE, FRAME_SIZE)
    blend(canvas, resized, PAD - Math.trunc((FRAME_SIZE - AVATAR_SIZE) / 2), PAD - Math.trunc((FRAME_SIZE - AVATAR_SIZE) / 2))
  }
  drawTextWithStroke(canvas.ctx, nameLines[0]!, textX, PAD + 6, { font: nameFont, fill: STEAM_WHITE })
  drawTextWithStroke(canvas.ctx, subtitle, textX, PAD + 38, { font: subFont, fill: STEAM_MUTED })
  canvas.ctx.fillStyle = `rgb(${STEAM_GREEN_BG[0]},${STEAM_GREEN_BG[1]},${STEAM_GREEN_BG[2]})`
  canvas.ctx.strokeStyle = `rgb(${STEAM_GREEN_TOP[0]},${STEAM_GREEN_TOP[1]},${STEAM_GREEN_TOP[2]})`
  canvas.ctx.lineWidth = 1
  canvas.ctx.beginPath()
  canvas.ctx.roundRect(badgeX, badgeY, badgeWidth, 26, 4)
  canvas.ctx.fill()
  canvas.ctx.stroke()
  drawTextWithStroke(canvas.ctx, badgeText, badgeX + 10, badgeY + 5, { font: badgeFont, fill: BADGE_TEXT_COLOR })
  canvas.ctx.strokeStyle = `rgb(${STEAM_BORDER[0]},${STEAM_BORDER[1]},${STEAM_BORDER[2]})`
  canvas.ctx.beginPath()
  canvas.ctx.moveTo(PAD, PAD + HEADER_H + 0.5)
  canvas.ctx.lineTo(BATCH_WIDTH - PAD, PAD + HEADER_H + 0.5)
  canvas.ctx.stroke()

  measure.font = rowFont
  const nameInk = inkTextMetrics(measure, 'Ag')
  const nameLineHeight = Math.max(1, nameInk.height + nameInk.top)
  measure.font = metaFont
  const metaInk = inkTextMetrics(measure, 'Ag')
  const metaLineHeight = Math.max(1, metaInk.height + metaInk.top)
  for (const [index, entry] of entries.entries()) {
    const rowY = rowsTop + index * (ROW_H + ROW_GAP)
    const thumbY = rowY + Math.trunc((ROW_H - THUMB_H) / 2)
    canvas.ctx.fillStyle = `rgb(${COVER_PLACEHOLDER[0]},${COVER_PLACEHOLDER[1]},${COVER_PLACEHOLDER[2]})`
    canvas.ctx.strokeStyle = `rgb(${STEAM_BORDER[0]},${STEAM_BORDER[1]},${STEAM_BORDER[2]})`
    canvas.ctx.fillRect(THUMB_X, thumbY, THUMB_W, THUMB_H)
    canvas.ctx.strokeRect(THUMB_X + 0.5, thumbY + 0.5, THUMB_W - 1, THUMB_H - 1)
    const cover = input.covers?.[index] ?? null
    if (cover) blend(canvas, containImage(cover, THUMB_W - 2, THUMB_H - 2), THUMB_X + 1, thumbY + 1)
    else {
      canvas.ctx.font = thumbFont
      canvas.ctx.fillStyle = `rgb(${STEAM_MUTED[0]},${STEAM_MUTED[1]},${STEAM_MUTED[2]})`
      canvas.ctx.textAlign = 'center'
      canvas.ctx.textBaseline = 'middle'
      canvas.ctx.fillText('STEAM', THUMB_X + THUMB_W / 2, thumbY + THUMB_H / 2)
    }
    const appid = pyStr(entry.appid ?? '').trim()
    const gameName = pyStr(entry.name ?? '').trim() || `AppID ${appid || '未知'}`
    const nameText = wrapText(measure, gameName, rowFont, NAME_MAX_W, 1)[0]!
    const blockHeight = nameLineHeight + (appid ? metaLineHeight + 2 : 0)
    const textTop = rowY + Math.max(0, Math.trunc((ROW_H - blockHeight) / 2))
    drawTextWithStroke(canvas.ctx, nameText, NAME_X, textTop, { font: rowFont, fill: STEAM_WHITE })
    if (appid) drawTextWithStroke(canvas.ctx, `appid ${appid}`, NAME_X, textTop + nameLineHeight + 2, { font: metaFont, fill: STEAM_MUTED })
    canvas.ctx.font = metaFont
    canvas.ctx.fillStyle = `rgb(${STEAM_MUTED[0]},${STEAM_MUTED[1]},${STEAM_MUTED[2]})`
    canvas.ctx.textAlign = 'right'
    canvas.ctx.textBaseline = 'middle'
    canvas.ctx.fillText(`#${(input.startIndex ?? 1) + index}`, BATCH_WIDTH - PAD, rowY + ROW_H / 2)
    if (index < entries.length - 1) {
      const dividerY = rowY + ROW_H + Math.trunc(ROW_GAP / 2)
      canvas.ctx.strokeStyle = `rgb(${STEAM_BORDER[0]},${STEAM_BORDER[1]},${STEAM_BORDER[2]})`
      canvas.ctx.beginPath()
      canvas.ctx.moveTo(NAME_X, dividerY + 0.5)
      canvas.ctx.lineTo(BATCH_WIDTH - PAD, dividerY + 0.5)
      canvas.ctx.stroke()
    }
  }
  if (!entries.length) {
    canvas.ctx.font = metaFont
    canvas.ctx.fillStyle = `rgb(${STEAM_MUTED[0]},${STEAM_MUTED[1]},${STEAM_MUTED[2]})`
    canvas.ctx.textAlign = 'center'
    canvas.ctx.textBaseline = 'middle'
    canvas.ctx.fillText('暂无新入库游戏', BATCH_WIDTH / 2, rowsTop + ROW_H / 2)
  }

  const footerY = footerTop + Math.trunc((FOOTER_H - 14) / 2) - 2
  if (pyTruthy(input.addedAt)) {
    drawTextWithStroke(canvas.ctx, `入库时间 ${formatTs(input.addedAt)}`, PAD, footerY, { font: smallFont, fill: STEAM_MUTED })
  }
  let watermarkX = BATCH_WIDTH - 14
  if (pyTruthy(input.version)) {
    const text = `v${input.version}`
    measure.font = watermarkFont
    const width = measureText(measure, text, 9).width
    watermarkX = BATCH_WIDTH - width - 14
    drawTextWithStroke(canvas.ctx, text, watermarkX, footerY, { font: watermarkFont, fill: [63, 82, 104] })
  }
  const page = Math.trunc(Number(input.page || 1)) || 1
  const pages = Math.trunc(Number(input.pages || 1)) || 1
  if (pages > 1) {
    const text = `第 ${page}/${pages} 页`
    measure.font = smallFont
    const width = measureText(measure, text, 11).width
    drawTextWithStroke(canvas.ctx, text, watermarkX - 16 - width, footerY, { font: smallFont, fill: STEAM_MUTED })
  }
  return canvas
}

export async function renderOwnedGamesBatch(input: OwnedGamesBatchInput): Promise<Buffer> {
  return toPng(await renderOwnedGamesBatchSurface(input))
}

/** 简单的并发上限执行器。 */
async function mapLimited<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++
      if (index >= items.length) return
      results[index] = await task(items[index]!)
    }
  })
  await Promise.all(workers)
  return results
}

export interface BatchMediaOptions {
  steamid: string
  avatarUrl?: string | null
  pageSize?: number
  coverConcurrency?: number
  media: {
    getAvatarPath(steamid: string, url: string | null): Promise<string | null>
    resolveAvatarFrame(steamid: string): Promise<string | null>
    getHorizontalCoverPath(gameid: string, options?: { appid?: unknown }): Promise<string | null>
    getCoverPath(gameid: string, gameName: string, options?: { appid?: unknown }): Promise<string | null>
  }
}

/** 异步入口：并发取头像 / 头像框 / 本页封面，任何单项失败都降级。 */
export async function renderOwnedGamesBatchWithMedia(
  input: Omit<OwnedGamesBatchInput, 'avatar' | 'avatarFrame' | 'covers'> & BatchMediaOptions,
): Promise<Buffer> {
  const entries = input.items.map((item) => (item && typeof item === 'object' ? item : {}))
  const [avatar, frame, covers] = await Promise.all([
    input.media.getAvatarPath(input.steamid, input.avatarUrl ?? null).catch(() => null),
    input.media.resolveAvatarFrame(input.steamid).catch(() => null),
    mapLimited(entries, coverConcurrency(input.coverConcurrency), async (entry) => {
      const appid = pyStr(entry.appid ?? '').trim()
      if (!appid) return null
      const horizontal = await input.media.getHorizontalCoverPath(appid, { appid: entry.appid }).catch(() => null)
      const horizontalImage = await openOrNone(horizontal)
      if (horizontalImage) return horizontalImage
      const vertical = await input.media.getCoverPath(appid, pyStr(entry.name ?? ''), { appid: entry.appid }).catch(() => null)
      return openOrNone(vertical)
    }),
  ])
  const declared = Math.trunc(Number(input.pageSize || 0)) || 0
  const perPage = declared > 0 ? declared : entries.length
  const page = Math.max(1, Math.trunc(Number(input.page || 1)) || 1)
  const startIndex = (page - 1) * Math.max(1, perPage) + 1
  return renderOwnedGamesBatch({
    ...input,
    avatar,
    avatarFrame: frame,
    covers,
    startIndex,
    addedCount: input.addedCount ?? entries.length,
  })
}
