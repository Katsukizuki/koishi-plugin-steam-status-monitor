/**
 * 游戏库「新入库」富卡（owned_game.py 的 TypeScript 移植）。
 *
 * 左列：头像 / 名称 / 游戏库总数 / 新入库标题 / 双语评价 / 发行日期；
 * 右列：封面 / 商店描述 / 标签 / 开发商与发行商。商店数据缺失时自动降级。
 */
import { pyStr, pyTruthy } from '../../domain/pyCompat.js'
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
import {
  STEAM_BLUE,
  STEAM_BORDER,
  STEAM_CARD,
  STEAM_GREEN_BG,
  STEAM_GREEN_TOP,
  STEAM_MUTED,
  STEAM_PAGE,
  STEAM_TEXT,
  STEAM_WHITE,
  containImage,
  downloadRenderImage,
  plainText,
  wrapText,
} from './gameDetailShared.js'

export const CARD_WIDTH = 820
export const LEFT_X = 22
export const LEFT_W = 300
export const RIGHT_X = 344
export const RIGHT_W = 454
export const AVATAR_SIZE = 64
export const FRAME_SIZE = AVATAR_SIZE + 12
export const BADGE_TEXT_COLOR: RGB = [210, 243, 76]
export const COVER_PLACEHOLDER: RGB = [31, 48, 65]

export type RenderAsset = string | Surface | null

export function reviewColor(text: unknown): RGB {
  if (text === '好评如潮') return [129, 173, 81]
  if (text === '特别好评' || text === '多半好评') return [130, 200, 90]
  if (text === '好评') return [150, 205, 95]
  if (text === '褒贬不一') return [222, 180, 60]
  if (text === '多半差评' || text === '特别差评') return [225, 120, 70]
  if (text === '差评' || text === '差评如潮') return [225, 80, 80]
  return STEAM_BLUE
}

export function formatTs(timestamp: unknown): string {
  if (timestamp === null || timestamp === undefined || timestamp === '') return ''
  const value = Math.trunc(Number(timestamp))
  const date = new Date(value * 1000)
  if (!Number.isFinite(date.getTime())) return ''
  const pad = (part: number): string => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 把路径 / Surface / 异常统一成可绘制素材；保留透明通道。 */
export async function openOrNone(value: RenderAsset | Error): Promise<Surface | null> {
  if (value === null || value instanceof Error) return null
  if (typeof value !== 'string') return value
  const image = await loadLocalImage(value)
  if (!image) return null
  const surface = createSurface(image.width, image.height)
  surface.ctx.drawImage(image, 0, 0)
  return surface
}

export interface OwnedGameCardData {
  name?: unknown
  english_name?: unknown
  original_name?: unknown
  short_description?: unknown
  header_image?: unknown
  image?: unknown
  genres?: unknown
  categories?: unknown
  developers?: unknown
  publishers?: unknown
  release_date?: unknown
  review_all?: unknown
  review_schinese?: unknown
  [key: string]: unknown
}

export interface OwnedGameInput {
  playerName: string
  gameName: string
  avatar?: RenderAsset
  avatarFrame?: RenderAsset
  cover?: RenderAsset
  cardData?: OwnedGameCardData | null
  ownedCount?: number
  addedAt?: unknown
  version?: string | null
  resources: RenderResources
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
const asStrings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

export async function renderOwnedGameSurface(input: OwnedGameInput): Promise<Surface> {
  const resources = input.resources
  const data = input.cardData ?? {}
  const font = (size: number, bold = false): string =>
    resources.fonts.use(bold ? resources.boldFontPath : resources.regularFontPath, size, bold) ?? fallbackFont(size, bold)
  const nameFont = font(24, true)
  const labelFont = font(14)
  const bodyFont = font(16)
  const reviewFont = font(16)
  const tagFont = font(13)
  const miniFont = font(11)
  const badgeFont = font(14)
  const newFont = font(18)
  const measure = createSurface(1, 1).ctx
  const avatar = await openOrNone(input.avatar ?? null)
  const frame = await openOrNone(input.avatarFrame ?? null)
  const cover = await openOrNone(input.cover ?? null)

  // 左列测量
  const nameX = LEFT_X + (avatar ? AVATAR_SIZE + 16 : 0)
  const nameLines = wrapText(measure, pyStr(input.playerName || 'Steam 玩家'), nameFont, Math.max(120, LEFT_X + LEFT_W - nameX), 2)
  const badgeText = `游戏库 ${Math.trunc(Number(input.ownedCount || 0))} 款`
  measure.font = badgeFont
  const badgeWidth = measureText(measure, badgeText, 14).width + 20
  const title = pyStr(input.gameName || '未知游戏')
  let titleFont = font(18, true)
  let titleLines = wrapText(measure, title, titleFont, LEFT_W - 4, 2)
  for (const size of [26, 22, 18]) {
    const candidate = font(size, true)
    const lines = wrapText(measure, title, candidate, LEFT_W - 4)
    if (lines.length <= 2) {
      titleFont = candidate
      titleLines = lines
      break
    }
  }
  const englishName = pyStr(data.english_name || data.original_name || '')
  const reviewAll = asRecord(data.review_all)
  const reviewZh = asRecord(data.review_schinese)
  const releaseDate = pyStr(asRecord(data.release_date).date ?? '').trim()
  const hasReviews = Boolean(
    pyTruthy(reviewAll.text) || reviewAll.percent !== null && reviewAll.percent !== undefined ||
    pyTruthy(reviewZh.text) || reviewZh.percent !== null && reviewZh.percent !== undefined,
  )

  // 右列测量
  const description = pyTruthy(data) ? plainText(data.short_description) : ''
  const descLines = description ? wrapText(measure, description, bodyFont, RIGHT_W - 8, 6) : []
  const tags: string[] = []
  if (pyTruthy(data)) {
    const genres = Array.isArray(data.genres) ? data.genres.map((item) => pyStr(asRecord(item).description ?? '')).filter(Boolean) : []
    const categories = Array.isArray(data.categories) ? data.categories.map((item) => pyStr(asRecord(item).description ?? '')).filter(Boolean) : []
    for (const tag of [...genres, ...categories]) if (!tags.includes(tag)) tags.push(tag)
    if (tags.length > 8) tags.length = 8
  }
  const developer = asStrings(data.developers).join('、')
  const publisher = asStrings(data.publishers).join('、')

  const coverWidth = RIGHT_W
  let coverHeight = 216
  if (cover) coverHeight = Math.max(120, Math.min(240, Math.round(coverWidth * (cover.height / Math.max(1, cover.width)))))
  let rightBottom = 22 + coverHeight + 14
  if (descLines.length) rightBottom += descLines.length * 24 + 8
  let tagRows = 0
  let tagX = 0
  measure.font = tagFont
  for (const tag of tags) {
    const tagWidth = measureText(measure, tag, 13).width + 18
    if (tagX && tagX + tagWidth > RIGHT_W) {
      tagRows++
      tagX = 0
    }
    tagX += tagWidth + 6
  }
  if (tags.length) tagRows++
  if (tags.length) rightBottom += tagRows * 28 + 6
  if (developer || publisher) rightBottom += 22

  // 左列堆叠
  let leftY = 22 + Math.max(AVATAR_SIZE, nameLines.length * 34)
  const badgeTop = leftY + 16
  leftY = badgeTop + 26 + 12
  const dividerY = leftY
  leftY += 12 + 24
  const titleTop = leftY
  const titleLineHeight = Number.parseFloat(titleFont.match(/(\d+)px/)?.[1] ?? '18') + 8
  leftY += titleLines.length * titleLineHeight
  if (englishName) leftY += 22
  if (hasReviews) leftY += 16 + 24 * 2
  if (releaseDate) leftY += 8 + 22
  const cardHeight = Math.max(leftY, rightBottom) + 46

  const canvas = createSurface(CARD_WIDTH, cardHeight)
  canvas.ctx.fillStyle = `rgb(${STEAM_PAGE[0]},${STEAM_PAGE[1]},${STEAM_PAGE[2]})`
  canvas.ctx.fillRect(0, 0, CARD_WIDTH, cardHeight)
  canvas.ctx.fillStyle = `rgb(${STEAM_CARD[0]},${STEAM_CARD[1]},${STEAM_CARD[2]})`
  canvas.ctx.strokeStyle = `rgb(${STEAM_BORDER[0]},${STEAM_BORDER[1]},${STEAM_BORDER[2]})`
  canvas.ctx.lineWidth = 2
  canvas.ctx.beginPath()
  canvas.ctx.roundRect(1, 1, CARD_WIDTH - 2, cardHeight - 2, 10)
  canvas.ctx.fill()
  canvas.ctx.stroke()

  // 左列
  if (avatar) blend(canvas, applyMask(avatar, roundedMask(AVATAR_SIZE, AVATAR_SIZE, Math.trunc(AVATAR_SIZE / 5)).canvas), LEFT_X, 22)
  if (frame) {
    const resized = createSurface(FRAME_SIZE, FRAME_SIZE)
    resized.ctx.drawImage(frame.canvas, 0, 0, FRAME_SIZE, FRAME_SIZE)
    blend(canvas, resized, LEFT_X - Math.trunc((FRAME_SIZE - AVATAR_SIZE) / 2), 22 - Math.trunc((FRAME_SIZE - AVATAR_SIZE) / 2))
  }
  for (const [index, line] of nameLines.entries()) {
    drawTextWithStroke(canvas.ctx, line, nameX, 26 + index * 34, { font: nameFont, fill: STEAM_WHITE })
  }
  canvas.ctx.fillStyle = `rgb(${STEAM_GREEN_BG[0]},${STEAM_GREEN_BG[1]},${STEAM_GREEN_BG[2]})`
  canvas.ctx.strokeStyle = `rgb(${STEAM_GREEN_TOP[0]},${STEAM_GREEN_TOP[1]},${STEAM_GREEN_TOP[2]})`
  canvas.ctx.lineWidth = 1
  canvas.ctx.beginPath()
  canvas.ctx.roundRect(LEFT_X, badgeTop, badgeWidth, 26, 4)
  canvas.ctx.fill()
  canvas.ctx.stroke()
  drawTextWithStroke(canvas.ctx, badgeText, LEFT_X + 10, badgeTop + 5, { font: badgeFont, fill: BADGE_TEXT_COLOR })

  canvas.ctx.strokeStyle = `rgb(${STEAM_BORDER[0]},${STEAM_BORDER[1]},${STEAM_BORDER[2]})`
  canvas.ctx.beginPath()
  canvas.ctx.moveTo(LEFT_X, dividerY + 0.5)
  canvas.ctx.lineTo(LEFT_X + LEFT_W, dividerY + 0.5)
  canvas.ctx.stroke()
  drawTextWithStroke(canvas.ctx, '新入库', LEFT_X, dividerY + 12, { font: newFont, fill: STEAM_BLUE })

  let textY = titleTop
  for (const line of titleLines) {
    drawTextWithStroke(canvas.ctx, line, LEFT_X, textY, { font: titleFont, fill: STEAM_WHITE })
    textY += titleLineHeight
  }
  if (englishName) {
    drawTextWithStroke(canvas.ctx, Array.from(englishName).slice(0, 44).join(''), LEFT_X, textY + 2, { font: labelFont, fill: STEAM_MUTED })
    textY += 22
  }
  if (hasReviews) {
    textY += 16
    for (const [label, review] of [['全部评测', reviewAll], ['中文评测', reviewZh]] as const) {
      const verdict = pyStr(review.text || '暂无评价')
      const extra: string[] = []
      if (review.percent !== null && review.percent !== undefined) extra.push(`${review.percent}%`)
      if (pyTruthy(review.total)) extra.push(`(${Number(review.total).toLocaleString('en-US')})`)
      drawTextWithStroke(canvas.ctx, label, LEFT_X, textY, { font: labelFont, fill: STEAM_MUTED })
      drawTextWithStroke(canvas.ctx, verdict, LEFT_X + 76, textY - 1, { font: reviewFont, fill: reviewColor(verdict) })
      if (extra.length) drawTextWithStroke(canvas.ctx, extra.join(' '), LEFT_X + 168, textY, { font: labelFont, fill: STEAM_MUTED })
      textY += 24
    }
  }
  if (releaseDate) {
    textY += 8
    drawTextWithStroke(canvas.ctx, '发行日期', LEFT_X, textY, { font: labelFont, fill: STEAM_MUTED })
    drawTextWithStroke(canvas.ctx, releaseDate, LEFT_X + 66, textY, { font: labelFont, fill: STEAM_TEXT })
  }

  // 右列
  const coverTop = 22
  canvas.ctx.fillStyle = `rgb(${COVER_PLACEHOLDER[0]},${COVER_PLACEHOLDER[1]},${COVER_PLACEHOLDER[2]})`
  canvas.ctx.strokeStyle = `rgb(${STEAM_BORDER[0]},${STEAM_BORDER[1]},${STEAM_BORDER[2]})`
  canvas.ctx.fillRect(RIGHT_X, coverTop, coverWidth, coverHeight)
  canvas.ctx.strokeRect(RIGHT_X + 0.5, coverTop + 0.5, coverWidth - 1, coverHeight - 1)
  if (cover) {
    blend(canvas, containImage(cover, coverWidth - 2, coverHeight - 2), RIGHT_X + 1, coverTop + 1)
  } else {
    const placeholderFont = font(25, true)
    canvas.ctx.font = placeholderFont
    canvas.ctx.fillStyle = `rgb(${STEAM_BLUE[0]},${STEAM_BLUE[1]},${STEAM_BLUE[2]})`
    canvas.ctx.textAlign = 'center'
    canvas.ctx.textBaseline = 'middle'
    canvas.ctx.fillText('STEAM', RIGHT_X + coverWidth / 2, coverTop + coverHeight / 2)
  }

  let y = coverTop + coverHeight + 14
  if (descLines.length) {
    for (const line of descLines) {
      drawTextWithStroke(canvas.ctx, line, RIGHT_X, y, { font: bodyFont, fill: STEAM_TEXT })
      y += 24
    }
    y += 8
  }
  if (tags.length) {
    let x = RIGHT_X
    for (const tag of tags) {
      measure.font = tagFont
      const tagWidth = measureText(measure, tag, 13).width + 18
      if (x + tagWidth > RIGHT_X + RIGHT_W) {
        x = RIGHT_X
        y += 28
      }
      canvas.ctx.fillStyle = 'rgb(31,54,72)'
      canvas.ctx.strokeStyle = 'rgb(55,91,116)'
      canvas.ctx.lineWidth = 1
      canvas.ctx.beginPath()
      canvas.ctx.roundRect(x, y, tagWidth, 23, 3)
      canvas.ctx.fill()
      canvas.ctx.stroke()
      canvas.ctx.font = tagFont
      canvas.ctx.fillStyle = `rgb(${STEAM_BLUE[0]},${STEAM_BLUE[1]},${STEAM_BLUE[2]})`
      canvas.ctx.textAlign = 'center'
      canvas.ctx.textBaseline = 'middle'
      canvas.ctx.fillText(tag, x + tagWidth / 2, y + 11.5)
      x += tagWidth + 6
    }
    y += 34
  }
  if (developer || publisher) {
    drawTextWithStroke(
      canvas.ctx,
      Array.from(`开发商：${developer || '未知'}    发行商：${publisher || '未知'}`).slice(0, 64).join(''),
      RIGHT_X,
      y,
      { font: labelFont, fill: STEAM_MUTED },
    )
  }

  if (pyTruthy(input.addedAt)) {
    drawTextWithStroke(canvas.ctx, `入库时间 ${formatTs(input.addedAt)}`, LEFT_X, cardHeight - 32, { font: miniFont, fill: STEAM_MUTED })
  }
  if (pyTruthy(input.version)) {
    const versionFont = font(9)
    const text = `v${input.version}`
    measure.font = versionFont
    const width = measureText(measure, text, 9).width
    drawTextWithStroke(canvas.ctx, text, CARD_WIDTH - width - 14, cardHeight - 30, { font: versionFont, fill: [63, 82, 104] })
  }
  return canvas
}

export async function renderOwnedGame(input: OwnedGameInput): Promise<Buffer> {
  return toPng(await renderOwnedGameSurface(input))
}

/** 异步素材入口：并发取头像 / 头像框 / 封面，任一失败都不阻断出图。 */
export async function renderOwnedGameWithMedia(
  input: Omit<OwnedGameInput, 'avatar' | 'avatarFrame' | 'cover'> & {
    steamid: string
    avatarUrl?: string | null
    appid?: string | number | null
    media: {
      getAvatarPath(steamid: string, url: string | null): Promise<string | null>
      resolveAvatarFrame(steamid: string): Promise<string | null>
      getHorizontalCoverPath(gameid: string, options?: { appid?: string | number | null }): Promise<string | null>
      getCoverPath(gameid: string, gameName: string, options?: { appid?: string | number | null }): Promise<string | null>
    }
  },
): Promise<Buffer> {
  const coverUrl = pyStr(input.cardData?.header_image || input.cardData?.image || '')
  const [avatar, frame, downloaded, horizontal, vertical] = await Promise.allSettled([
    input.media.getAvatarPath(input.steamid, input.avatarUrl ?? null),
    input.media.resolveAvatarFrame(input.steamid),
    downloadRenderImage(input.resources, coverUrl),
    input.media.getHorizontalCoverPath(pyStr(input.appid ?? ''), { appid: input.appid }),
    input.media.getCoverPath(pyStr(input.appid ?? ''), pyStr(input.gameName), { appid: input.appid }),
  ])
  const value = <T>(result: PromiseSettledResult<T>): T | null => (result.status === 'fulfilled' ? result.value : null)
  const cover = value(downloaded) ?? (await openOrNone(value(horizontal))) ?? (await openOrNone(value(vertical)))
  return renderOwnedGame({
    ...input,
    avatar: value(avatar),
    avatarFrame: value(frame),
    cover,
  })
}
