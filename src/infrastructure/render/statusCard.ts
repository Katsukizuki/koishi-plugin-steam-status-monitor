/**
 * Discord 风格的「上下线通知」卡片（status_card.py 的 TypeScript 移植）。
 *
 * 视觉契约：默认 512×192；所有几何量基于 1000×350 基准稿等比派生；内部按 supersample 倍绘制，
 * 包含渐变背景、模糊光斑、暗角、毛玻璃卡片、头像光晕、状态圆点与可选详情行。
 *
 * 与原实现的差别：Pillow 的 paste / alpha_composite / filter 换成 canvas 的 drawImage /
 * globalCompositeOperation / ctx.filter；输出固定为 PNG Buffer，不再写临时文件。
 */
import { pyRound } from '../../domain/pyCompat.js'
import {
  applyMask,
  blend,
  blurSurface,
  circleMask,
  coverResize,
  createSurface,
  cropSurface,
  drawTextMiddle,
  enhanceSurface,
  haloMask,
  linearGradient,
  loadLocalImage,
  measureText,
  placeholder,
  ringMask,
  roundedMask,
  scaleAlpha,
  toPng,
  verticalGradient,
  vignetteSurface,
  type RGB,
  type RGBA,
  type Surface,
} from './canvas.js'
import { fallbackFont, type RenderResources } from './resources.js'


const BASE_WIDTH = 1000
const BASE_HEIGHT = 350

export interface CardStyle {
  width: number
  height: number
  supersample: number
  bgTop: RGB
  bgBottom: RGB
  blobs: readonly (readonly [number, number, number, RGB, number])[]
  blobBlur: number
  vignette: number
  cardMarginX: number
  cardMarginY: number
  cardRadius: number
  cardBlur: number
  cardBrightness: number
  cardSaturation: number
  cardTint: RGBA
  cardBorderWidth: number
  cardBorderTopAlpha: number
  cardBorderBottomAlpha: number
  cardShadowAlpha: number
  cardShadowBlur: number
  cardShadowOffset: number
  avatarDiameter: number
  avatarPaddingLeft: number
  avatarRingWidth: number
  avatarRingColor: RGBA
  avatarGlowColor: RGB
  avatarGlowRadius: number
  avatarGlowAlpha: number
  textLeft: number
  nameFontSize: number
  statusFontSize: number
  gameFontSize: number
  nameColor: RGB
  statusColor: RGB
  gameColor: RGB
  dotRadius: number
  dotGap: number
  gapNameStatus: number
  gapStatusGame: number
  textBlockOffset: number
  statusOfflineColor: RGB
  detailFontSize: number
  detailColor: RGB
  gapStatusDetail: number
  iconSize: readonly [number, number]
  iconRadius: number
  iconPaddingRight: number
  iconBorderWidth: number
  iconBorderAlpha: number
  iconShadowAlpha: number
}

const BASE_STYLE: CardStyle = {
  width: BASE_WIDTH,
  height: BASE_HEIGHT,
  supersample: 2,
  bgTop: [26, 38, 54],
  bgBottom: [10, 15, 23],
  blobs: [
    [0.14, 0.52, 0.46, [68, 152, 220], 205],
    [0.4, 0.08, 0.4, [48, 112, 178], 135],
    [0.74, 0.26, 0.34, [56, 176, 154], 95],
    [0.96, 0.86, 0.4, [34, 104, 180], 95],
  ],
  blobBlur: 70,
  vignette: 0.12,
  cardMarginX: 32,
  cardMarginY: 26,
  cardRadius: 30,
  cardBlur: 16,
  cardBrightness: 1.14,
  cardSaturation: 1.16,
  cardTint: [255, 255, 255, 22],
  cardBorderWidth: 1.6,
  cardBorderTopAlpha: 130,
  cardBorderBottomAlpha: 22,
  cardShadowAlpha: 90,
  cardShadowBlur: 18,
  cardShadowOffset: 8,
  avatarDiameter: 180,
  avatarPaddingLeft: 24,
  avatarRingWidth: 2.2,
  avatarRingColor: [240, 250, 255, 190],
  avatarGlowColor: [140, 206, 255],
  avatarGlowRadius: 15,
  avatarGlowAlpha: 235,
  textLeft: 272,
  nameFontSize: 52,
  statusFontSize: 26,
  gameFontSize: 52,
  nameColor: [248, 250, 253],
  statusColor: [134, 208, 245],
  gameColor: [248, 250, 253],
  dotRadius: 5,
  dotGap: 20,
  gapNameStatus: 13,
  gapStatusGame: 16,
  textBlockOffset: 6,
  statusOfflineColor: [150, 158, 168],
  detailFontSize: 30,
  detailColor: [170, 180, 192],
  gapStatusDetail: 8,
  iconSize: [136, 220],
  iconRadius: 28,
  iconPaddingRight: 28,
  iconBorderWidth: 2,
  iconBorderAlpha: 150,
  iconShadowAlpha: 110,
}

/** 以 1000×350 为基准等比派生尺寸；多出来的竖直空间平分到卡片上下边距。 */
export function cardStyleForSize(
  width: number,
  height: number,
  overrides: Partial<CardStyle> & { supersample?: number } = {},
): CardStyle {
  const scale = Math.min(width / BASE_WIDTH, height / BASE_HEIGHT)
  const k = (value: number): number => Math.max(1, pyRound(value * scale))
  const f = (value: number): number => Math.max(0.6, value * scale)
  const cardHeight = pyRound(BASE_HEIGHT * scale) - 2 * k(BASE_STYLE.cardMarginY)
  const marginY = Math.max(0, pyRound((height - cardHeight) / 2))
  return {
    ...BASE_STYLE,
    width,
    height,
    supersample: overrides.supersample ?? BASE_STYLE.supersample,
    blobBlur: f(BASE_STYLE.blobBlur),
    cardMarginX: k(BASE_STYLE.cardMarginX),
    cardMarginY: marginY,
    cardRadius: k(BASE_STYLE.cardRadius),
    cardBlur: f(BASE_STYLE.cardBlur),
    cardBorderWidth: f(BASE_STYLE.cardBorderWidth),
    cardShadowBlur: f(BASE_STYLE.cardShadowBlur),
    cardShadowOffset: k(BASE_STYLE.cardShadowOffset),
    avatarDiameter: k(BASE_STYLE.avatarDiameter),
    avatarPaddingLeft: k(BASE_STYLE.avatarPaddingLeft),
    avatarRingWidth: f(BASE_STYLE.avatarRingWidth),
    avatarGlowRadius: f(BASE_STYLE.avatarGlowRadius),
    textLeft: k(BASE_STYLE.textLeft),
    nameFontSize: k(BASE_STYLE.nameFontSize),
    statusFontSize: k(BASE_STYLE.statusFontSize),
    gameFontSize: k(BASE_STYLE.gameFontSize),
    dotRadius: f(BASE_STYLE.dotRadius),
    dotGap: k(BASE_STYLE.dotGap),
    gapNameStatus: k(BASE_STYLE.gapNameStatus),
    gapStatusGame: k(BASE_STYLE.gapStatusGame),
    textBlockOffset: k(BASE_STYLE.textBlockOffset),
    detailFontSize: k(BASE_STYLE.detailFontSize),
    gapStatusDetail: k(BASE_STYLE.gapStatusDetail),
    iconSize: [k(BASE_STYLE.iconSize[0]), k(BASE_STYLE.iconSize[1])],
    iconRadius: k(BASE_STYLE.iconRadius),
    iconPaddingRight: k(BASE_STYLE.iconPaddingRight),
    iconBorderWidth: f(BASE_STYLE.iconBorderWidth),
    ...overrides,
  }
}

/** 默认输出 512×192，3 倍超采样保证小字锐利。 */
export const DEFAULT_STYLE = cardStyleForSize(512, 192, { supersample: 3 })
/** 上下线卡：状态行 20px、详情行 12px。 */
export const PRESENCE_CARD_STYLE: CardStyle = { ...DEFAULT_STYLE, statusFontSize: 20, detailFontSize: 12 }

function solidSurface(width: number, height: number, color: RGB | RGBA): Surface {
  const surface = createSurface(width, height)
  surface.ctx.fillStyle = color.length === 4
    ? `rgba(${color[0]},${color[1]},${color[2]},${color[3] / 255})`
    : `rgb(${color[0]},${color[1]},${color[2]})`
  surface.ctx.fillRect(0, 0, width, height)
  return surface
}

function maskedColor(width: number, height: number, color: RGB | RGBA, mask: Surface): Surface {
  const surface = applyMask(solidSurface(width, height, color), mask.canvas)
  return surface
}

function drawBackground(style: CardStyle, s: number): Surface {
  const width = style.width * s
  const height = style.height * s
  const bg = verticalGradient(width, height, style.bgTop, style.bgBottom)

  const blobs = createSurface(width, height)
  for (const [cxRatio, cyRatio, radiusRatio, color, alpha] of style.blobs) {
    const cx = cxRatio * width
    const cy = cyRatio * height
    const radius = radiusRatio * width
    blobs.ctx.fillStyle = `rgba(${color[0]},${color[1]},${color[2]},${alpha / 255})`
    blobs.ctx.beginPath()
    blobs.ctx.arc(cx, cy, radius, 0, Math.PI * 2)
    blobs.ctx.fill()
  }
  blend(bg, blurSurface(blobs, style.blobBlur * s), 0, 0)

  if (style.vignette > 0) blend(bg, maskedColor(width, height, [0, 0, 0], vignetteSurface(width, height, style.vignette)), 0, 0)
  return bg
}

function drawCard(bg: Surface, style: CardStyle, s: number): Surface {
  const canvas = clone(bg)
  const mx = style.cardMarginX * s
  const my = style.cardMarginY * s
  const cw = canvas.width - mx * 2
  const ch = canvas.height - my * 2
  const radius = style.cardRadius * s

  // 外阴影
  const pad = Math.trunc(style.cardShadowBlur * s * 2)
  const shadow = createSurface(cw + pad * 2, ch + pad * 2)
  shadow.ctx.fillStyle = `rgba(0,0,0,${style.cardShadowAlpha / 255})`
  shadow.ctx.beginPath()
  shadow.ctx.roundRect(pad, pad, cw, ch, radius)
  shadow.ctx.fill()
  blend(canvas, blurSurface(shadow, style.cardShadowBlur * s), mx - pad, my - pad + style.cardShadowOffset * s)

  // 毛玻璃：背景裁切 → 模糊 → 提亮/饱和 → 白霜 → 圆角蒙版
  let glass = cropSurface(canvas, mx, my, cw, ch)
  glass = blurSurface(glass, style.cardBlur * s)
  glass = enhanceSurface(glass, style.cardBrightness, style.cardSaturation)
  glass.ctx.fillStyle = `rgba(${style.cardTint[0]},${style.cardTint[1]},${style.cardTint[2]},${style.cardTint[3] / 255})`
  glass.ctx.fillRect(0, 0, cw, ch)
  glass = applyMask(glass, roundedMask(cw, ch, radius).canvas)
  blend(canvas, glass, mx, my)

  // 顶部亮、底部淡的渐变描边
  const ring = ringMask(cw, ch, radius, Math.max(style.cardBorderWidth * s, s))
  const borderGradient = linearGradient(
    cw,
    ch,
    [
      { at: 0, color: [255, 255, 255, style.cardBorderTopAlpha] },
      { at: 1, color: [255, 255, 255, style.cardBorderBottomAlpha] },
    ],
    true,
  )
  blend(canvas, applyMask(borderGradient, ring.canvas), mx, my)
  return canvas
}

function clone(source: Surface): Surface {
  const result = createSurface(source.width, source.height)
  result.ctx.drawImage(source.canvas, 0, 0)
  return result
}

async function loadAsset(source: string | Surface | null, width: number, height: number, label: string, focus: number, resources: RenderResources): Promise<Surface> {
  if (source instanceof Object && 'canvas' in source) {
    const surface = source as Surface
    return surface.width === width && surface.height === height ? surface : coverResize(surface, width, height, focus)
  }
  const image = await loadLocalImage(source as string | null)
  if (image) return coverResize(image, width, height, focus)
  resources.logger.warn(`素材不可用，使用占位图: ${typeof source === 'string' ? source : label}`)
  return placeholder(width, height, label, fallbackFont(Math.max(12, Math.trunc(height / 7)), true))
}

function drawAvatar(canvas: Surface, avatar: Surface, style: CardStyle, s: number): void {
  const mx = style.cardMarginX * s
  const my = style.cardMarginY * s
  const ch = canvas.height - my * 2
  const diameter = style.avatarDiameter * s
  const ax = mx + style.avatarPaddingLeft * s
  const ay = my + Math.floor((ch - diameter) / 2)
  const cx = ax + diameter / 2
  const cy = ay + diameter / 2

  const glowRadius = style.avatarGlowRadius * s
  const pad = Math.trunc(glowRadius * 2) + 4 * s
  const glowSize = diameter + pad * 2
  const wide = maskedColor(glowSize, glowSize, style.avatarGlowColor, haloMask(glowSize, diameter / 2, diameter / 2 + glowRadius * 2.4, 2.6))
  blend(canvas, scaleAlpha(wide, style.avatarGlowAlpha / 5 / 255), Math.trunc(cx - glowSize / 2), Math.trunc(cy - glowSize / 2))
  const tight = maskedColor(glowSize, glowSize, style.avatarGlowColor, haloMask(glowSize, diameter / 2, diameter / 2 + glowRadius, 2.2))
  blend(canvas, scaleAlpha(tight, style.avatarGlowAlpha / 255), Math.trunc(cx - glowSize / 2), Math.trunc(cy - glowSize / 2))

  blend(canvas, applyMask(avatar, circleMask(diameter).canvas), ax, ay)

  const ringWidth = Math.max(pyRound(style.avatarRingWidth * s), 1)
  const ring = createSurface(diameter + 4 * ringWidth, diameter + 4 * ringWidth)
  ring.ctx.strokeStyle = `rgba(${style.avatarRingColor[0]},${style.avatarRingColor[1]},${style.avatarRingColor[2]},${style.avatarRingColor[3] / 255})`
  ring.ctx.lineWidth = ringWidth
  ring.ctx.beginPath()
  ring.ctx.arc(2 * ringWidth + diameter / 2, 2 * ringWidth + diameter / 2, diameter / 2, 0, Math.PI * 2)
  ring.ctx.stroke()
  blend(canvas, ring, ax - 2 * ringWidth, ay - 2 * ringWidth)
}

interface TextFonts {
  name: string
  nameSize: number
  status: string
  statusSize: number
  game: string
  gameSize: number
  detail: string | null
  detailSize: number
}

function drawText(
  canvas: Surface,
  userName: string,
  statusText: string,
  gameName: string,
  detailText: string,
  style: CardStyle,
  s: number,
  online: boolean,
  fonts: TextFonts,
): void {
  const ctx = canvas.ctx
  ctx.font = fonts.name
  const nameMetrics = measureText(ctx, userName, fonts.nameSize)
  ctx.font = fonts.status
  const statusMetrics = statusText ? measureText(ctx, statusText, fonts.statusSize) : null
  ctx.font = fonts.game
  const gameMetrics = gameName ? measureText(ctx, gameName, fonts.gameSize) : null
  ctx.font = fonts.detail ?? fonts.status
  const detailMetrics = detailText && fonts.detail ? measureText(ctx, detailText, fonts.detailSize) : null

  const gap1 = statusText ? style.gapNameStatus * s : 0
  const gap2 = gameName ? style.gapStatusGame * s : 0
  const gap3 = detailMetrics ? style.gapStatusDetail * s : 0
  const total =
    nameMetrics.lineHeight +
    gap1 +
    (statusMetrics?.lineHeight ?? 0) +
    gap2 +
    (gameMetrics?.lineHeight ?? 0) +
    gap3 +
    (detailMetrics?.lineHeight ?? 0)
  const top = (canvas.height - total) / 2 + style.textBlockOffset * s
  const cyName = top + nameMetrics.lineHeight / 2
  const cyStatus = cyName + nameMetrics.lineHeight / 2 + gap1 + (statusMetrics?.lineHeight ?? 0) / 2
  const cyGame = cyStatus + (statusMetrics?.lineHeight ?? 0) / 2 + gap2 + (gameMetrics?.lineHeight ?? 0) / 2
  const cyDetail = cyGame + (gameMetrics?.lineHeight ?? 0) / 2 + gap3 + (detailMetrics?.lineHeight ?? 0) / 2

  const x = style.textLeft * s
  const statusColor = online ? style.statusColor : style.statusOfflineColor
  drawTextMiddle(ctx, userName, x, cyName, { font: fonts.name, color: style.nameColor })

  if (statusText && statusMetrics) {
    const dotRadius = style.dotRadius * s
    const dotCx = x + dotRadius
    const haloSize = Math.max(1, Math.trunc(dotRadius * 8))
    const halo = createSurface(haloSize, haloSize)
    const haloRadius = dotRadius * 2.2
    halo.ctx.fillStyle = `rgba(${statusColor[0]},${statusColor[1]},${statusColor[2]},${90 / 255})`
    halo.ctx.beginPath()
    halo.ctx.arc(haloSize / 2, haloSize / 2, haloRadius, 0, Math.PI * 2)
    halo.ctx.fill()
    blend(canvas, blurSurface(halo, dotRadius * 0.9), Math.trunc(dotCx - haloSize / 2), Math.trunc(cyStatus - haloSize / 2))

    canvas.ctx.fillStyle = `rgb(${statusColor[0]},${statusColor[1]},${statusColor[2]})`
    canvas.ctx.beginPath()
    canvas.ctx.arc(dotCx, cyStatus, dotRadius, 0, Math.PI * 2)
    canvas.ctx.fill()
    drawTextMiddle(ctx, statusText, x + dotRadius * 2 + style.dotGap * s, cyStatus, { font: fonts.status, color: statusColor })
  }
  if (gameName && gameMetrics) drawTextMiddle(ctx, gameName, x, cyGame, { font: fonts.game, color: style.gameColor })
  if (detailText && detailMetrics && fonts.detail) {
    drawTextMiddle(ctx, detailText, x, cyDetail, { font: fonts.detail, color: style.detailColor })
  }
}

async function drawIcon(canvas: Surface, icon: Surface, style: CardStyle, s: number): Promise<void> {
  const mx = style.cardMarginX * s
  const my = style.cardMarginY * s
  const cw = canvas.width - mx * 2
  const ch = canvas.height - my * 2
  const radius = style.iconRadius * s
  const [iw, ih] = [style.iconSize[0] * s, style.iconSize[1] * s]
  const ix = mx + cw - style.iconPaddingRight * s - iw
  const iy = my + Math.floor((ch - ih) / 2)

  const pad = Math.max(10 * s, 4 * s)
  const shadow = createSurface(iw + pad * 2, ih + pad * 2)
  shadow.ctx.fillStyle = `rgba(0,0,0,${style.iconShadowAlpha / 255})`
  shadow.ctx.beginPath()
  shadow.ctx.roundRect(pad, pad, iw, ih, radius)
  shadow.ctx.fill()
  blend(canvas, blurSurface(shadow, pad * 0.6), ix - pad, iy - pad + 3 * s)

  blend(canvas, applyMask(icon, roundedMask(iw, ih, radius).canvas), ix, iy)
  const ring = ringMask(iw, ih, radius, Math.max(style.iconBorderWidth * s, s))
  blend(canvas, maskedColor(iw, ih, [255, 255, 255, style.iconBorderAlpha], ring), ix, iy)
}

export interface StatusCardInput {
  userName: string
  statusText: string
  gameName: string
  avatarPath: string | Surface | null
  /** null 表示没有游戏上下文，整个图标区跳过。 */
  gameIconPath: string | Surface | null
  statusOnline?: boolean
  style?: CardStyle
  detailText?: string
  avatarFocus?: number
  iconFocus?: number
  resources: RenderResources
}

/** 生成卡片并降采样到最终尺寸。 */
export async function generateStatusCardSurface(input: StatusCardInput): Promise<Surface> {
  const style = input.style ?? DEFAULT_STYLE
  const s = Math.max(1, Math.trunc(style.supersample))
  if (style.width < 200 || style.height < 120) throw new Error('画布尺寸过小，宽至少 200、高至少 120')
  const resources = input.resources
  let canvas = drawBackground(style, s)
  canvas = drawCard(canvas, style, s)

  const avatarSize = style.avatarDiameter * s
  const avatar = await loadAsset(input.avatarPath, avatarSize, avatarSize, 'AVATAR', input.avatarFocus ?? 0.5, resources)
  drawAvatar(canvas, avatar, style, s)

  if (input.gameIconPath !== null) {
    const icon = await loadAsset(
      input.gameIconPath,
      style.iconSize[0] * s,
      style.iconSize[1] * s,
      'ICON',
      input.iconFocus ?? 0.5,
      resources,
    )
    await drawIcon(canvas, icon, style, s)
  }

  const boldFont = (size: number): string =>
    resources.fonts.use(resources.boldFontPath, size, true) ?? fallbackFont(size, true)
  const regularFont = (size: number): string =>
    resources.fonts.use(resources.regularFontPath, size, false) ?? fallbackFont(size, false)
  const nameSize = style.nameFontSize * s
  const statusSize = style.statusFontSize * s
  const gameSize = style.gameFontSize * s
  const detailSize = style.detailFontSize * s
  const name = boldFont(nameSize)
  const status = regularFont(statusSize)
  const game = style.gameFontSize === style.nameFontSize ? name : boldFont(gameSize)
  const detail = input.detailText ? regularFont(detailSize) : null

  drawText(
    canvas,
    input.userName,
    input.statusText,
    input.gameName,
    input.detailText ?? '',
    style,
    s,
    input.statusOnline ?? true,
    { name, nameSize, status, statusSize, game, gameSize, detail, detailSize },
  )

  const output = createSurface(style.width, style.height)
  output.ctx.imageSmoothingEnabled = true
  output.ctx.imageSmoothingQuality = 'high'
  output.ctx.drawImage(canvas.canvas, 0, 0, style.width, style.height)
  return output
}

/** 输出 PNG Buffer。 */
export async function generateStatusCard(input: StatusCardInput): Promise<Buffer> {
  return toPng(await generateStatusCardSurface(input))
}
