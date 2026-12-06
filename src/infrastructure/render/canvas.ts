/**
 * Pillow 风格的 canvas 工具层。
 *
 * 对应原插件 status_card.py 里的基础工具（渐变、蒙版、光晕、cover 裁切、贴图、字体）
 * 与 presence_card.py 的头像框合成 / 版本水印。所有绘制都在显式创建的 canvas 上进行；
 * 字体注册封装在 FontBook 实例里，由运行时持有，避免模块级可变状态。
 */
import { createCanvas, GlobalFonts, loadImage } from '@napi-rs/canvas'
import type { Canvas, FontKey, Image, SKRSContext2D } from '@napi-rs/canvas'
import { createHash } from 'node:crypto'
import { pyFixed, pyRound } from '../../domain/pyCompat.js'

export type RGB = readonly [number, number, number]
export type RGBA = readonly [number, number, number, number]

export interface Surface {
  canvas: Canvas
  ctx: SKRSContext2D
  width: number
  height: number
}

export const rgba = (color: RGB, alpha = 255): RGBA => [color[0], color[1], color[2], alpha]
export const cssColor = (color: RGB | RGBA): string =>
  color.length === 4 ? `rgba(${color[0]},${color[1]},${color[2]},${color[3] / 255})` : `rgb(${color[0]},${color[1]},${color[2]})`

export function createSurface(width: number, height: number): Surface {
  const canvas = createCanvas(Math.max(1, Math.trunc(width)), Math.max(1, Math.trunc(height)))
  return { canvas, ctx: canvas.getContext('2d'), width: canvas.width, height: canvas.height }
}

export function cloneSurface(source: Surface): Surface {
  const surface = createSurface(source.width, source.height)
  surface.ctx.drawImage(source.canvas, 0, 0)
  return surface
}

const drawable = (source: Surface | Canvas | Image): Canvas | Image => ('canvas' in source ? source.canvas : source)

/** 把图层按坐标合成到 base；越界部分由 canvas 自动裁掉。 */
export function blend(base: Surface, layer: Surface | Canvas | Image, x: number, y: number): void {
  base.ctx.drawImage(drawable(layer), Math.trunc(x), Math.trunc(y))
}

/** 从画布中裁出一块，返回独立画布。 */
export function cropSurface(source: Surface, x: number, y: number, width: number, height: number): Surface {
  const result = createSurface(width, height)
  result.ctx.drawImage(source.canvas, x, y, width, height, 0, 0, width, height)
  return result
}

/** 竖直线性渐变（对应 _vertical_gradient）。 */
export function verticalGradient(width: number, height: number, top: RGB, bottom: RGB): Surface {
  const surface = createSurface(width, height)
  // 与 Pillow 的 _vertical_gradient 一致：逐行按 y/(h-1) 计算，避免 CSS 渐变在像素中心采样造成的半行偏差
  const image = surface.ctx.createImageData(width, height)
  for (let y = 0; y < height; y++) {
    const t = y / Math.max(height - 1, 1)
    const red = pyRound(top[0] + (bottom[0] - top[0]) * t)
    const green = pyRound(top[1] + (bottom[1] - top[1]) * t)
    const blue = pyRound(top[2] + (bottom[2] - top[2]) * t)
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4
      image.data[offset] = red
      image.data[offset + 1] = green
      image.data[offset + 2] = blue
      image.data[offset + 3] = 255
    }
  }
  surface.ctx.putImageData(image, 0, 0)
  return surface
}

/** 与 Pillow 的 int() 一致向下取整的竖直线性渐变（game_start / game_end 使用）。 */
export function verticalGradientTrunc(width: number, height: number, top: RGB, bottom: RGB): Surface {
  const surface = createSurface(width, height)
  const image = surface.ctx.createImageData(width, height)
  for (let y = 0; y < height; y++) {
    const ratio = y / Math.max(height - 1, 1)
    const red = Math.trunc(top[0] * (1 - ratio) + bottom[0] * ratio)
    const green = Math.trunc(top[1] * (1 - ratio) + bottom[1] * ratio)
    const blue = Math.trunc(top[2] * (1 - ratio) + bottom[2] * ratio)
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4
      image.data[offset] = red
      image.data[offset + 1] = green
      image.data[offset + 2] = blue
      image.data[offset + 3] = 255
    }
  }
  surface.ctx.putImageData(image, 0, 0)
  return surface
}

/** 圆角矩形 Alpha 蒙版。 */
export function roundedMask(width: number, height: number, radius: number): Surface {
  const surface = createSurface(width, height)
  surface.ctx.fillStyle = '#fff'
  surface.ctx.beginPath()
  surface.ctx.roundRect(0, 0, width, height, Math.max(0, radius))
  surface.ctx.fill()
  return surface
}

/** 圆形 Alpha 蒙版。 */
export function circleMask(diameter: number): Surface {
  const surface = createSurface(diameter, diameter)
  surface.ctx.fillStyle = '#fff'
  surface.ctx.beginPath()
  surface.ctx.arc(diameter / 2, diameter / 2, diameter / 2, 0, Math.PI * 2)
  surface.ctx.fill()
  return surface
}

/** 圆角矩形描边环蒙版：外圆角矩形减去内圆角矩形。 */
export function ringMask(width: number, height: number, radius: number, lineWidth: number): Surface {
  const surface = roundedMask(width, height, radius)
  const inset = Math.max(1, Math.round(lineWidth))
  surface.ctx.globalCompositeOperation = 'destination-out'
  surface.ctx.beginPath()
  surface.ctx.roundRect(inset, inset, width - 1 - inset * 2, height - 1 - inset * 2, Math.max(0, radius - inset))
  surface.ctx.fill()
  return surface
}

/** 用蒙版裁切一张图，返回带透明通道的新画布。 */
export function applyMask(image: Surface | Canvas | Image, mask: Surface | Canvas): Surface {
  const width = image.width
  const height = image.height
  const surface = createSurface(width, height)
  surface.ctx.drawImage(drawable(image), 0, 0)
  surface.ctx.globalCompositeOperation = 'destination-in'
  surface.ctx.drawImage(drawable(mask), 0, 0, width, height)
  return surface
}

/** 等比缩放 + 居中裁切（CSS object-fit: cover）。 */
export function coverResize(image: Image | Canvas | Surface, width: number, height: number, focus = 0.5): Surface {
  const source = drawable(image)
  const scale = Math.max(width / source.width, height / source.height)
  const scaledWidth = Math.max(1, pyRound(source.width * scale))
  const scaledHeight = Math.max(1, pyRound(source.height * scale))
  const resized = createSurface(scaledWidth, scaledHeight)
  resized.ctx.imageSmoothingEnabled = true
  resized.ctx.imageSmoothingQuality = 'high'
  resized.ctx.drawImage(source, 0, 0, scaledWidth, scaledHeight)
  const left = Math.min(Math.max(pyRound((scaledWidth - width) * focus), 0), scaledWidth - width)
  const top = Math.min(Math.max(pyRound((scaledHeight - height) * focus), 0), scaledHeight - height)
  const result = createSurface(width, height)
  result.ctx.drawImage(resized.canvas, left, top, width, height, 0, 0, width, height)
  return result
}

/** 读取本地图片；失败返回 null，由调用方决定占位或忽略。 */
export async function loadLocalImage(path: string | null | undefined): Promise<Image | null> {
  if (!path) return null
  try {
    return await loadImage(path)
  } catch {
    return null
  }
}

/** 占位图：蓝灰渐变 + 居中文字。 */
export function placeholder(width: number, height: number, label: string, font: string): Surface {
  const surface = verticalGradient(width, height, [58, 82, 110], [26, 38, 54])
  surface.ctx.fillStyle = 'rgba(255,255,255,0.59)'
  surface.ctx.font = font
  surface.ctx.textAlign = 'center'
  surface.ctx.textBaseline = 'middle'
  surface.ctx.fillText(label, width / 2, height / 2)
  return surface
}

/** 对图层做高斯模糊；radius 单位为像素。 */
export function blurSurface(source: Surface | Canvas | Image, radius: number): Surface {
  const width = source.width
  const height = source.height
  const result = createSurface(width, height)
  result.ctx.filter = `blur(${radius}px)`
  result.ctx.drawImage(drawable(source), 0, 0)
  result.ctx.filter = 'none'
  return result
}

/** 调整亮度与饱和度（Pillow ImageEnhance 的等价物）。 */
export function enhanceSurface(source: Surface, brightness: number, saturation: number): Surface {
  const result = cloneSurface(source)
  result.ctx.filter = `brightness(${brightness}) saturate(${saturation})`
  result.ctx.drawImage(source.canvas, 0, 0)
  result.ctx.filter = 'none'
  return result
}

/** 把整张图的 Alpha 乘以 0~1 的系数。 */
export function scaleAlpha(source: Surface, factor: number): Surface {
  const result = cloneSurface(source)
  result.ctx.globalCompositeOperation = 'destination-in'
  result.ctx.fillStyle = `rgba(255,255,255,${Math.min(Math.max(factor, 0), 1)})`
  result.ctx.fillRect(0, 0, result.width, result.height)
  return result
}

/**
 * 从 rInner 到 rOuter 平滑衰减的径向光晕蒙版（对应 _halo_mask）。
 * 内部按 res×res 计算后放大，和原实现一样用低成本拿到平滑梯度。
 */
export function haloMask(diameter: number, rInner: number, rOuter: number, power = 2.2, res = 128): Surface {
  const small = createSurface(res, res)
  const image = small.ctx.createImageData(res, res)
  const center = res / 2
  const scale = res / diameter
  const inner = rInner * scale
  const outer = rOuter * scale
  const span = Math.max(outer - inner, 1e-6)
  for (let y = 0; y < res; y++) {
    for (let x = 0; x < res; x++) {
      const distance = Math.hypot(x + 0.5 - center, y + 0.5 - center)
      let alpha = 0
      if (distance <= inner) alpha = 255
      else if (distance < outer) alpha = Math.trunc(255 * (1 - (distance - inner) / span) ** power)
      const offset = (y * res + x) * 4
      image.data[offset] = 255
      image.data[offset + 1] = 255
      image.data[offset + 2] = 255
      image.data[offset + 3] = alpha
    }
  }
  small.ctx.putImageData(image, 0, 0)
  const result = createSurface(diameter, diameter)
  result.ctx.imageSmoothingEnabled = true
  result.ctx.imageSmoothingQuality = 'high'
  result.ctx.drawImage(small.canvas, 0, 0, diameter, diameter)
  return result
}

/** 用径向渐变生成四角暗角（对应 Pillow radial_gradient 的二次曲线）。 */
export function vignetteSurface(width: number, height: number, strength: number): Surface {
  const result = createSurface(width, height)
  const image = result.ctx.createImageData(width, height)
  const centerX = (width - 1) / 2
  const centerY = (height - 1) / 2
  const maxDistance = Math.hypot(centerX, centerY)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const normalized = Math.hypot(x - centerX, y - centerY) / maxDistance
      const alpha = Math.trunc(normalized ** 2 * 255 * strength)
      const offset = (y * width + x) * 4
      image.data[offset + 3] = alpha
    }
  }
  result.ctx.putImageData(image, 0, 0)
  return result
}

/** 水平 / 垂直渐变（用于卡片描边等）。 */
export function linearGradient(width: number, height: number, stops: readonly { at: number; color: RGBA }[], vertical = true): Surface {
  const result = createSurface(width, height)
  const gradient = vertical
    ? result.ctx.createLinearGradient(0, 0, 0, height)
    : result.ctx.createLinearGradient(0, 0, width, 0)
  for (const stop of stops) gradient.addColorStop(stop.at, cssColor(stop.color))
  result.ctx.fillStyle = gradient
  result.ctx.fillRect(0, 0, width, height)
  return result
}

/** Pillow 的 round()（四舍六入五成双），用于几何计算。 */
export { pyRound }

/** 文本测量结果；fontBoundingBox 缺失时用经验行高兜底。 */
export interface TextMetrics {
  width: number
  ascent: number
  descent: number
  lineHeight: number
}

export function measureText(ctx: SKRSContext2D, text: string, fallbackSize: number): TextMetrics {
  const metrics = ctx.measureText(text)
  const ascent = metrics.fontBoundingBoxAscent ?? fallbackSize * 0.9
  const descent = metrics.fontBoundingBoxDescent ?? fallbackSize * 0.2
  return { width: metrics.width, ascent, descent, lineHeight: ascent + descent }
}

/** 文字的“墨迹”尺寸与顶部留白，对应 Pillow textbbox 的宽高和 bbox[1]。 */
export function inkTextMetrics(ctx: SKRSContext2D, text: string): { width: number; height: number; top: number; bottom: number } {
  const metrics = ctx.measureText(text)
  const fontAscent = metrics.fontBoundingBoxAscent ?? Number.parseFloat(ctx.font) * 0.9
  const fontDescent = metrics.fontBoundingBoxDescent ?? Number.parseFloat(ctx.font) * 0.2
  const ascent = metrics.actualBoundingBoxAscent ?? fontAscent
  const descent = metrics.actualBoundingBoxDescent ?? fontDescent
  return { width: metrics.width, height: ascent + descent, top: fontAscent - ascent, bottom: descent }
}

/** 以“行垂直中心”绘制文字（Pillow anchor="lm"）。 */
export function drawTextMiddle(
  ctx: SKRSContext2D,
  text: string,
  x: number,
  centerY: number,
  options: { font: string; color: RGB | RGBA },
): void {
  ctx.save()
  ctx.font = options.font
  ctx.fillStyle = cssColor(options.color)
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.fillText(text, x, centerY)
  ctx.restore()
}

/** 带描边的文字（Pillow draw.text(stroke_width=...) 的等价物）。 */
export function drawTextWithStroke(
  ctx: SKRSContext2D,
  text: string,
  x: number,
  y: number,
  options: { font: string; fill: RGB | RGBA; strokeWidth?: number; strokeFill?: RGB | RGBA; baseline?: 'top' | 'middle' | 'bottom' | 'alphabetic' | 'hanging' | 'ideographic' },
): void {
  ctx.save()
  ctx.font = options.font
  ctx.textAlign = 'left'
  ctx.textBaseline = options.baseline ?? 'top'
  if (options.strokeWidth && options.strokeFill) {
    ctx.strokeStyle = cssColor(options.strokeFill)
    ctx.lineWidth = options.strokeWidth
    ctx.lineJoin = 'round'
    ctx.strokeText(text, x, y)
  }
  ctx.fillStyle = cssColor(options.fill)
  ctx.fillText(text, x, y)
  ctx.restore()
}

/** 等宽字体格式的 MB 显示（与字体包进度条一致）。 */
export const formatMiB = (bytes: number): string => pyFixed(bytes / (1024 * 1024), 1)

/**
 * 字体簿：把字体文件注册到 canvas 的全局字体表，并返回可直接赋给 ctx.font 的 CSS 字体串。
 * 相同路径只注册一次；注册失败的路径返回 null，由调用方继续尝试下一个候选。
 */
export class FontBook {
  private readonly registered = new Map<string, { family: string; key: FontKey } | null>()

  use(path: string | null | undefined, sizePx: number, bold: boolean): string | null {
    if (!path) return null
    let entry = this.registered.get(path)
    if (entry === undefined) {
      const family = `ssm-${createHash('sha1').update(path).digest('hex').slice(0, 16)}`
      try {
        const key = GlobalFonts.registerFromPath(path, family)
        entry = key ? { family, key } : null
      } catch {
        entry = null
      }
      this.registered.set(path, entry)
    }
    if (!entry) return null
    return `${bold ? 700 : 400} ${sizePx}px "${entry.family}"`
  }

  /** 按候选顺序找一个能注册的字体；全部失败时返回 null。 */
  first(candidates: readonly (string | null | undefined)[], sizePx: number, bold: boolean): string | null {
    for (const candidate of candidates) {
      const font = this.use(candidate, sizePx, bold)
      if (font) return font
    }
    return null
  }

  /** 注销本实例注册的字体，避免热重载后污染进程级全局字体表。 */
  dispose(): void {
    const keys: FontKey[] = []
    for (const entry of this.registered.values()) {
      if (entry) keys.push(entry.key)
    }
    this.registered.clear()
    if (keys.length) GlobalFonts.removeBatch(keys)
  }
}

/** 把画布缩到目标尺寸输出 PNG（对应最终 LANCZOS 降采样）。 */
export function toPng(source: Surface, width = source.width, height = source.height): Buffer {
  if (width === source.width && height === source.height) return source.canvas.toBuffer('image/png')
  const result = createSurface(width, height)
  result.ctx.imageSmoothingEnabled = true
  result.ctx.imageSmoothingQuality = 'high'
  result.ctx.drawImage(source.canvas, 0, 0, width, height)
  return result.canvas.toBuffer('image/png')
}

/** 头像框预合成：头像缩到中间 80%，头像框铺满整张（对应 presence_card._compose_avatar_with_frame）。 */
export async function composeAvatarWithFrame(avatarPath: string, framePath: string, size = 256): Promise<Surface | null> {
  const [avatar, frame] = await Promise.all([loadLocalImage(avatarPath), loadLocalImage(framePath)])
  if (!avatar || !frame) return null
  const surface = createSurface(size, size)
  const inner = pyRound(size * 0.8)
  const offset = Math.floor((size - inner) / 2)
  const resized = coverResize(avatar, inner, inner)
  surface.ctx.drawImage(resized.canvas, offset, offset)
  const fullFrame = coverResize(frame, size, size)
  surface.ctx.drawImage(fullFrame.canvas, 0, 0)
  return surface
}

/** 在卡片右下角补画版本水印（对应 presence_card._draw_version_watermark）。 */
export function drawVersionWatermark(source: Surface, version: string, font: string): Surface {
  const result = cloneSurface(source)
  result.ctx.font = font
  const text = `v${version}`
  const metrics = measureText(result.ctx, text, 7)
  drawTextMiddle(result.ctx, text, result.width - metrics.width - 6, result.height - metrics.lineHeight / 2 - 4, {
    font,
    color: [115, 150, 105],
  })
  return result
}
