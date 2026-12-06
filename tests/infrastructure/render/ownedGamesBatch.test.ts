import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FontBook, createSurface } from '../../../src/infrastructure/render/canvas.js'
import type { RenderResources } from '../../../src/infrastructure/render/resources.js'
import {
  BATCH_WIDTH,
  batchCardHeight,
  coverConcurrency,
  renderOwnedGamesBatch,
  renderOwnedGamesBatchSurface,
  renderOwnedGamesBatchWithMedia,
} from '../../../src/infrastructure/render/ownedGamesBatch.js'
import { silentLogger } from '../../../src/infrastructure/logging/logger.js'

const ITEMS = Array.from({ length: 8 }, (_, index) => ({ appid: String(570 + index), name: `游戏${index}` }))

function resources(): RenderResources {
  const regular = 'C:/Windows/Fonts/msyh.ttc'
  const bold = 'C:/Windows/Fonts/msyhbd.ttc'
  return {
    fonts: new FontBook(),
    regularFontPath: existsSync(regular) ? regular : null,
    boldFontPath: existsSync(bold) ? bold : null,
    dataDir: '.',
    imagesDir: resolve('assets/images'),
    logger: silentLogger,
  }
}

const pngSize = (data: Buffer): [number, number] => [data.readUInt32BE(16), data.readUInt32BE(20)]

async function pixels(data: Buffer) {
  const { loadImage } = await import('@napi-rs/canvas')
  const image = await loadImage(data)
  const canvas = createSurface(image.width, image.height)
  canvas.ctx.drawImage(image, 0, 0)
  return {
    width: image.width,
    height: image.height,
    at: (x: number, y: number) => [...canvas.ctx.getImageData(x, y, 1, 1).data].slice(0, 3),
  }
}

describe('BatchImageGeometryTests (ported from test_owned_games_batch_renderer.py)', () => {
  it('test_width_is_always_820', async () => {
    for (const count of [0, 1, 5, 8]) {
      const data = await renderOwnedGamesBatch({ playerName: '玩家', items: ITEMS.slice(0, count), ownedCount: 100, resources: resources() })
      expect(pngSize(data)[0]).toBe(BATCH_WIDTH)
    }
  })

  it('test_height_depends_only_on_row_count', async () => {
    const one = await renderOwnedGamesBatch({ playerName: '玩家', items: ITEMS.slice(0, 1), ownedCount: 1, resources: resources() })
    const eight = await renderOwnedGamesBatch({ playerName: '玩家', items: ITEMS, ownedCount: 1, resources: resources() })
    expect(pngSize(one)[1]).toBeLessThan(pngSize(eight)[1])
    expect(pngSize(one)[1]).toBeCloseTo(224, 0)
    expect(pngSize(eight)[1]).toBeCloseTo(728, 0)
    expect(batchCardHeight(1)).toBe(224)
    expect(batchCardHeight(8)).toBe(728)
  })

  it('test_long_name_does_not_wrap_to_two_lines', async () => {
    const longName = '超长游戏名称测试'.repeat(10)
    const short = await pixels(await renderOwnedGamesBatch({ playerName: '玩家', items: [{ appid: '1', name: '短名' }], resources: resources() }))
    const long = await pixels(await renderOwnedGamesBatch({ playerName: '玩家', items: [{ appid: '1', name: longName }], resources: resources() }))
    expect(short.height).toBe(long.height)
    const inkInGap = (image: typeof short) => {
      let count = 0
      for (let y = 114 + 34; y < 114 + 46; y++) {
        // 只统计接近白色的“游戏名”像素；AppID 元信息是灰色，不应算作第二行名字
        for (let x = 146; x < 700; x++) {
          const [r, g, b] = image.at(x, y)
          if (r > 180 && g > 180 && b > 180) count++
        }
      }
      return count
    }
    expect(inkInGap(long)).toBeLessThan(20)
    expect(inkInGap(short)).toBeLessThanOrEqual(inkInGap(long) + 20)
  })

  it('test_covers_none_and_empty_entries_render', async () => {
    for (const covers of [undefined, [null, null, null, null], []]) {
      const data = await renderOwnedGamesBatch({ playerName: '玩家', items: ITEMS.slice(0, 4), covers, ownedCount: 10, resources: resources() })
      expect(pngSize(data)[0]).toBe(BATCH_WIDTH)
    }
  })

  it('test_empty_items_still_produces_image', async () => {
    const data = await renderOwnedGamesBatch({ playerName: '玩家', items: [], ownedCount: 0, resources: resources() })
    expect(pngSize(data)[1]).toBeGreaterThanOrEqual(200)
  })

  it('test_page_footer_changes_pixels', async () => {
    const single = await renderOwnedGamesBatch({ playerName: '玩家', items: ITEMS.slice(0, 2), page: 1, pages: 1, resources: resources() })
    const paged = await renderOwnedGamesBatch({ playerName: '玩家', items: ITEMS.slice(0, 2), page: 2, pages: 5, resources: resources() })
    expect(single.equals(paged)).toBe(false)
  })

  it('test_avatar_frame_transparency_kept', async () => {
    const frame = createSurface(76, 76)
    frame.ctx.strokeStyle = 'rgba(255,200,0,1)'
    frame.ctx.lineWidth = 6
    frame.ctx.beginPath()
    frame.ctx.ellipse(38, 38, 36, 36, 0, 0, Math.PI * 2)
    frame.ctx.stroke()
    const avatar = createSurface(64, 64)
    avatar.ctx.fillStyle = 'rgb(200,30,30)'
    avatar.ctx.fillRect(0, 0, 64, 64)
    const image = await renderOwnedGamesBatchSurface({
      playerName: '玩家',
      items: ITEMS.slice(0, 1),
      avatar,
      avatarFrame: frame,
      ownedCount: 1,
      resources: resources(),
    })
    const center = [...image.ctx.getImageData(54, 54, 1, 1).data]
    expect(center[0]).toBeGreaterThan(120)
    expect(center[1]).toBeLessThan(90)
  })
})

describe('BatchWrapperTests (ported from test_owned_games_batch_renderer.py)', () => {
  const fail = async () => {
    throw new Error('cover down')
  }
  const missingMedia = {
    getAvatarPath: async () => null,
    resolveAvatarFrame: async () => null,
    getHorizontalCoverPath: async () => null,
    getCoverPath: async () => null,
  }

  it('test_cover_exception_still_returns_png', async () => {
    const data = await renderOwnedGamesBatchWithMedia({
      steamid: '76561198000000001',
      playerName: '玩家',
      avatarUrl: null,
      items: ITEMS.slice(0, 3),
      ownedCount: 5,
      addedCount: 3,
      resources: resources(),
      media: { ...missingMedia, getHorizontalCoverPath: fail, getCoverPath: fail },
    })
    expect(data.subarray(1, 4).toString('ascii')).toBe('PNG')
  })

  it('test_cover_concurrency_is_capped', async () => {
    let current = 0
    let peak = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const slow = async () => {
      current++
      peak = Math.max(peak, current)
      try {
        await gate
        return null
      } finally {
        current--
      }
    }
    const pending = renderOwnedGamesBatchWithMedia({
      steamid: 's1',
      playerName: '玩家',
      items: ITEMS,
      ownedCount: 8,
      addedCount: 8,
      coverConcurrency: 2,
      resources: resources(),
      media: { ...missingMedia, getHorizontalCoverPath: slow },
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(peak).toBeLessThanOrEqual(2)
    expect(peak).toBeGreaterThanOrEqual(1)
    release()
    const data = await pending
    expect(pngSize(data)[0]).toBe(BATCH_WIDTH)
  })

  it('test_all_resources_missing_still_rasterizes', async () => {
    const data = await renderOwnedGamesBatchWithMedia({
      steamid: 's1',
      playerName: '玩家',
      items: [],
      ownedCount: 0,
      addedCount: 0,
      resources: resources(),
      media: missingMedia,
    })
    expect(pngSize(data)[0]).toBe(BATCH_WIDTH)
  })

  it('continues row numbering across pages using page_size', async () => {
    const data = await renderOwnedGamesBatchWithMedia({
      steamid: 's1',
      playerName: '玩家',
      items: ITEMS.slice(0, 2),
      page: 3,
      pages: 4,
      pageSize: 8,
      ownedCount: 20,
      resources: resources(),
      media: missingMedia,
    })
    expect(pngSize(data)[0]).toBe(BATCH_WIDTH)
  })
})

describe('batch helpers', () => {
  it('clamps cover concurrency to 1..8 and falls back to 4', () => {
    expect(coverConcurrency(2)).toBe(2)
    expect(coverConcurrency(0)).toBe(4)
    expect(coverConcurrency('bad')).toBe(4)
    expect(coverConcurrency(-1)).toBe(1)
    expect(coverConcurrency(100)).toBe(8)
  })
})
