import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GlobalFonts } from '@napi-rs/canvas'
import {
  FontBook,
  applyMask,
  blurSurface,
  circleMask,
  composeAvatarWithFrame,
  coverResize,
  createSurface,
  drawVersionWatermark,
  haloMask,
  ringMask,
  roundedMask,
  toPng,
  verticalGradient,
  vignetteSurface,
} from '../../../src/infrastructure/render/canvas.js'
import { DEFAULT_STYLE, PRESENCE_CARD_STYLE, cardStyleForSize, generateStatusCard } from '../../../src/infrastructure/render/statusCard.js'
import { fallbackFont, type RenderResources } from '../../../src/infrastructure/render/resources.js'
import { silentLogger } from '../../../src/infrastructure/logging/logger.js'

function pngSize(data: Buffer): [number, number] {
  expect(data.subarray(1, 4).toString('ascii')).toBe('PNG')
  return [data.readUInt32BE(16), data.readUInt32BE(20)]
}

const pixel = (surface: ReturnType<typeof createSurface>, x: number, y: number) =>
  [...surface.ctx.getImageData(x, y, 1, 1).data]

const systemFont = (bold: boolean): string | null => {
  const candidate = bold ? 'C:/Windows/Fonts/msyhbd.ttc' : 'C:/Windows/Fonts/msyh.ttc'
  return existsSync(candidate) ? candidate : null
}

function resources(overrides: Partial<RenderResources> = {}): RenderResources {
  return {
    fonts: new FontBook(),
    regularFontPath: systemFont(false),
    boldFontPath: systemFont(true),
    dataDir: tmpdir(),
    imagesDir: resolve('assets/images'),
    logger: silentLogger,
    ...overrides,
  }
}

describe('canvas toolkit', () => {
  it('creates surfaces and encodes PNGs with the expected dimensions', () => {
    const surface = createSurface(32, 18)
    surface.ctx.fillStyle = '#f00'
    surface.ctx.fillRect(0, 0, 32, 18)
    expect(pngSize(toPng(surface))).toEqual([32, 18])
    expect(pixel(surface, 0, 0)).toEqual([255, 0, 0, 255])
  })

  it('builds rounded, circular and ring masks with the right alpha at centre and edge', () => {
    const rounded = roundedMask(20, 20, 5)
    expect(pixel(rounded, 10, 10)[3]).toBe(255)
    expect(pixel(rounded, 0, 0)[3]).toBe(0)

    const circle = circleMask(20)
    expect(pixel(circle, 10, 10)[3]).toBe(255)
    expect(pixel(circle, 0, 0)[3]).toBe(0)

    const ring = ringMask(20, 20, 4, 2)
    expect(pixel(ring, 10, 10)[3]).toBe(0)
    expect(pixel(ring, 1, 10)[3]).toBe(255)
  })

  it('applies a mask to an image', () => {
    const image = createSurface(20, 20)
    image.ctx.fillStyle = '#00f'
    image.ctx.fillRect(0, 0, 20, 20)
    const masked = applyMask(image, circleMask(20).canvas)
    expect(pixel(masked, 10, 10)).toEqual([0, 0, 255, 255])
    expect(pixel(masked, 0, 0)[3]).toBe(0)
  })

  it('generates a radial halo that is brightest at the inner edge and fades out', () => {
    const halo = haloMask(64, 10, 20, 2.2, 64)
    expect(pixel(halo, 32, 32)[3]).toBe(255)
    expect(pixel(halo, 32, 32)[3]).toBeGreaterThan(pixel(halo, 45, 32)[3])
    expect(pixel(halo, 45, 32)[3]).toBeGreaterThan(pixel(halo, 63, 32)[3])
  })

  it('covers and crops without distortion', () => {
    const source = createSurface(4, 2)
    source.ctx.fillStyle = '#f00'
    source.ctx.fillRect(0, 0, 2, 2)
    source.ctx.fillStyle = '#0f0'
    source.ctx.fillRect(2, 0, 2, 2)
    const covered = coverResize(source, 2, 2)
    expect(covered.width).toBe(2)
    expect(covered.height).toBe(2)
    expect(pixel(covered, 0, 0)).toEqual([255, 0, 0, 255])
    expect(pixel(covered, 1, 0)).toEqual([0, 255, 0, 255])
  })

  it('draws vertical gradients and a vignette that is transparent in the centre', () => {
    const gradient = verticalGradient(2, 2, [0, 0, 0], [255, 255, 255])
    expect(pixel(gradient, 0, 0)).toEqual([0, 0, 0, 255])
    expect(pixel(gradient, 0, 1)).toEqual([255, 255, 255, 255])

    const vignette = vignetteSurface(32, 32, 0.5)
    expect(pixel(vignette, 16, 16)[3]).toBe(0)
    expect(pixel(vignette, 0, 0)[3]).toBeGreaterThan(0)
  })

  it('blurs a layer without throwing and changes edge pixels', () => {
    const source = createSurface(16, 16)
    source.ctx.fillStyle = '#fff'
    source.ctx.fillRect(7, 0, 2, 16)
    const blurred = blurSurface(source, 2)
    expect(pixel(blurred, 7, 8)[3]).toBeGreaterThan(0)
    expect(pixel(blurred, 0, 8)[3]).toBe(0)
  })

  it('registers a font through FontBook and measures text', () => {
    const path = systemFont(false)
    const book = new FontBook()
    if (!path) return
    const font = book.use(path, 20, false)
    expect(font).toContain('20px')
    const surface = createSurface(200, 40)
    surface.ctx.font = font!
    expect(surface.ctx.measureText('测试').width).toBeGreaterThan(0)
    // 同一路径重复注册返回同一个字体族
    expect(book.use(path, 20, false)).toBe(font)
    expect(book.use(null, 20, false)).toBeNull()
    const family = /"([^"]+)"/.exec(font!)?.[1]
    expect(family).toBeTruthy()
    expect(GlobalFonts.has(family!)).toBe(true)
    book.dispose()
    expect(GlobalFonts.has(family!)).toBe(false)
  })
})

describe('status card', () => {
  it('derives geometry from the 1000×350 base and applies overrides', () => {
    const style = cardStyleForSize(512, 192, { supersample: 3, statusFontSize: 20 })
    expect(style.width).toBe(512)
    expect(style.height).toBe(192)
    expect(style.supersample).toBe(3)
    expect(style.statusFontSize).toBe(20)
    expect(style.cardRadius).toBeGreaterThan(0)
    expect(style.cardMarginY).toBeGreaterThanOrEqual(0)
    expect(DEFAULT_STYLE.width).toBe(512)
    expect(DEFAULT_STYLE.height).toBe(192)
    expect(PRESENCE_CARD_STYLE.statusFontSize).toBe(20)
    expect(PRESENCE_CARD_STYLE.detailFontSize).toBe(12)
  })

  it('renders a 512×192 PNG even without any assets', async () => {
    const data = await generateStatusCard({
      userName: '测试玩家',
      statusText: '已上线',
      gameName: '',
      avatarPath: null,
      gameIconPath: null,
      resources: resources(),
    })
    expect(pngSize(data)).toEqual([512, 192])
  })

  it('renders the offline style with a detail line and a game icon', async () => {
    const data = await generateStatusCard({
      userName: 'P',
      statusText: '已离线',
      gameName: 'VRChat',
      avatarPath: null,
      gameIconPath: null,
      statusOnline: false,
      detailText: '离线时间 12:30',
      resources: resources(),
    })
    expect(pngSize(data)).toEqual([512, 192])
    expect(data.length).toBeGreaterThan(1000)
  })

  it('rejects canvases that are too small', async () => {
    await expect(
      generateStatusCard({
        userName: 'P',
        statusText: '',
        gameName: '',
        avatarPath: null,
        gameIconPath: null,
        style: cardStyleForSize(100, 100),
        resources: resources(),
      }),
    ).rejects.toThrow('画布尺寸过小')
  })
})

describe('avatar frame composition and watermark', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'steam-monitor-render-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('composes the avatar in the middle 80% and the frame over the whole square', async () => {
    const avatar = createSurface(4, 4)
    avatar.ctx.fillStyle = '#f00'
    avatar.ctx.fillRect(0, 0, 4, 4)
    const frame = createSurface(4, 4)
    frame.ctx.fillStyle = '#00f'
    frame.ctx.fillRect(0, 0, 4, 4)
    const avatarPath = join(dir, 'avatar.png')
    const framePath = join(dir, 'frame.png')
    writeFileSync(avatarPath, toPng(avatar))
    writeFileSync(framePath, toPng(frame))

    const composed = await composeAvatarWithFrame(avatarPath, framePath)
    expect(composed).not.toBeNull()
    expect(composed!.width).toBe(256)
    // 头像框不透明，铺满后中心也是框架颜色
    expect(pixel(composed!, 128, 128)).toEqual([0, 0, 255, 255])
  })

  it('returns null when either asset is unreadable', async () => {
    const path = join(dir, 'broken.png')
    writeFileSync(path, 'not an image')
    expect(await composeAvatarWithFrame(path, path)).toBeNull()
    expect(await composeAvatarWithFrame(join(dir, 'missing.png'), path)).toBeNull()
  })

  it('draws the version watermark without changing the dimensions', () => {
    const source = createSurface(64, 32)
    const font = fallbackFont(7, true)
    const output = drawVersionWatermark(source, '1.2.3', font)
    expect(pngSize(toPng(output))).toEqual([64, 32])
  })
})
