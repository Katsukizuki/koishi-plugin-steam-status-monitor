import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FontBook, createSurface } from '../../../src/infrastructure/render/canvas.js'
import type { RenderResources } from '../../../src/infrastructure/render/resources.js'
import {
  formatTs,
  openOrNone,
  renderOwnedGame,
  renderOwnedGameSurface,
  renderOwnedGameWithMedia,
  reviewColor,
  type OwnedGameCardData,
} from '../../../src/infrastructure/render/ownedGame.js'
import { plainText, wrapText } from '../../../src/infrastructure/render/gameDetailShared.js'
import { silentLogger } from '../../../src/infrastructure/logging/logger.js'

const CARD_DATA: OwnedGameCardData = {
  name: '恸哭幽光',
  short_description: '一段用于测试的商店描述文案，重复出现以验证多行换行与截断逻辑。'.repeat(4),
  genres: [{ description: '冒险' }, { description: '独立' }],
  categories: [{ description: '单人' }, { description: '成就' }],
  developers: ['Studio'],
  publishers: ['Publisher'],
  release_date: { date: '2026-10-01' },
  review_all: { text: '特别好评', percent: 92, total: 12345 },
  review_schinese: { text: '好评如潮', percent: 96, total: 321 },
}

function resources(overrides: Partial<RenderResources> = {}): RenderResources {
  const regular = 'C:/Windows/Fonts/msyh.ttc'
  const bold = 'C:/Windows/Fonts/msyhbd.ttc'
  return {
    fonts: new FontBook(),
    regularFontPath: existsSync(regular) ? regular : null,
    boldFontPath: existsSync(bold) ? bold : null,
    dataDir: '.',
    imagesDir: resolve('assets/images'),
    logger: silentLogger,
    ...overrides,
  }
}

const pngSize = (data: Buffer): [number, number] => [data.readUInt32BE(16), data.readUInt32BE(20)]

describe('RenderOwnedGameImageTests (ported from test_owned_game_renderer.py)', () => {
  it('test_full_card_with_store_data', async () => {
    const data = await renderOwnedGame({
      playerName: '猫猫猫猫猫耳丶',
      gameName: '恸哭幽光',
      cardData: CARD_DATA,
      ownedCount: 268,
      addedAt: 1_760_000_000,
      version: '4.10.0',
      resources: resources(),
    })
    const [width, height] = pngSize(data)
    expect(width).toBe(820)
    expect(height).toBeGreaterThanOrEqual(280)
  })

  it('test_card_degrades_without_store_data', async () => {
    const data = await renderOwnedGame({
      playerName: '玩家',
      gameName: '未知游戏',
      cardData: null,
      ownedCount: 0,
      resources: resources(),
    })
    const [width, height] = pngSize(data)
    expect(width).toBe(820)
    expect(height).toBeGreaterThanOrEqual(280)
  })

  it('test_long_text_and_missing_assets_do_not_crash', async () => {
    const data = await renderOwnedGame({
      playerName: '非常非常非常非常非常长的玩家名字用于测试换行',
      gameName: '超长游戏名称测试第二行展示超长游戏名称测试'.repeat(2),
      cardData: { short_description: '' },
      ownedCount: 1,
      resources: resources(),
    })
    expect(pngSize(data)[0]).toBe(820)
    expect(pngSize(data)[1]).toBeGreaterThanOrEqual(280)
  })
})

describe('RenderOwnedGameWrapperTests (ported from test_owned_game_renderer.py)', () => {
  it('test_wrapper_offline_fallbacks_to_placeholder', async () => {
    const data = await renderOwnedGameWithMedia({
      steamid: '76561198000000001',
      playerName: '玩家',
      avatarUrl: null,
      appid: 570,
      gameName: 'Dota 2',
      ownedCount: 3,
      cardData: null,
      addedAt: 0,
      version: '4.10.0',
      resources: resources(),
      media: {
        getAvatarPath: async () => null,
        resolveAvatarFrame: async () => null,
        getHorizontalCoverPath: async () => null,
        getCoverPath: async () => null,
      },
    })
    expect(data.subarray(1, 4).toString('ascii')).toBe('PNG')
    expect(pngSize(data)[0]).toBe(820)
  })

  it('keeps rendering when every media request fails', async () => {
    const fail = async () => {
      throw new Error('offline')
    }
    const data = await renderOwnedGameWithMedia({
      steamid: 's1',
      playerName: 'P',
      gameName: 'G',
      appid: 1,
      resources: resources(),
      media: {
        getAvatarPath: fail,
        resolveAvatarFrame: fail,
        getHorizontalCoverPath: fail,
        getCoverPath: fail,
      },
    })
    expect(pngSize(data)[0]).toBe(820)
  })
})

describe('AvatarFrameAlphaTests (ported from test_owned_game_renderer.py)', () => {
  it('test_frame_transparency_kept_and_avatar_not_black', async () => {
    const frame = createSurface(76, 76)
    frame.ctx.strokeStyle = 'rgba(255,200,0,1)'
    frame.ctx.lineWidth = 6
    frame.ctx.beginPath()
    frame.ctx.ellipse(38, 38, 36, 36, 0, 0, Math.PI * 2)
    frame.ctx.stroke()
    expect([...frame.ctx.getImageData(38, 38, 1, 1).data][3]).toBe(0)

    const avatar = createSurface(64, 64)
    avatar.ctx.fillStyle = 'rgb(200,30,30)'
    avatar.ctx.fillRect(0, 0, 64, 64)
    const image = await renderOwnedGameSurface({
      playerName: '玩家',
      gameName: '测试游戏',
      avatar,
      avatarFrame: frame,
      cardData: null,
      ownedCount: 1,
      resources: resources(),
    })
    const center = [...image.ctx.getImageData(54, 54, 1, 1).data]
    expect(center[0]).toBeGreaterThan(120)
    expect(center[1]).toBeLessThan(90)
  })

  it('openOrNone rejects errors and unreadable files but keeps surfaces', async () => {
    const surface = createSurface(2, 2)
    expect(await openOrNone(surface)).toBe(surface)
    expect(await openOrNone(new Error('x'))).toBeNull()
    expect(await openOrNone(null)).toBeNull()
    expect(await openOrNone('definitely-missing.png')).toBeNull()
  })
})

describe('owned game helpers', () => {
  it('maps review verdicts to the same colours as the price card', () => {
    expect(reviewColor('好评如潮')).toEqual([129, 173, 81])
    expect(reviewColor('特别好评')).toEqual([130, 200, 90])
    expect(reviewColor('褒贬不一')).toEqual([222, 180, 60])
    expect(reviewColor('差评如潮')).toEqual([225, 80, 80])
    expect(reviewColor('未知')).toEqual([102, 192, 244])
  })

  it('strips HTML from store descriptions and wraps with an ellipsis', () => {
    expect(plainText('<p>Hello <b>world</b><br>next</p>')).toBe('Hello world next')
    expect(plainText('<script>bad()</script><img src="x">ok')).toBe('ok')
    const ctx = createSurface(1, 1).ctx
    ctx.font = '20px sans-serif'
    const lines = wrapText(ctx, '超'.repeat(100), ctx.font, 60, 2)
    expect(lines).toHaveLength(2)
    expect(lines[1]!.endsWith('…')).toBe(true)
  })

  it('formats added timestamps and returns empty for invalid ones', () => {
    const date = new Date(2026, 8, 2, 11, 26)
    expect(formatTs(Math.trunc(date.getTime() / 1000))).toBe('2026-09-02 11:26')
    expect(formatTs('bad')).toBe('')
    expect(formatTs(null)).toBe('')
  })

  it('renders a downloaded cover through the injected image downloader', async () => {
    const cover = createSurface(460, 215)
    cover.ctx.fillStyle = '#345'
    cover.ctx.fillRect(0, 0, 460, 215)
    const data = await renderOwnedGame({
      playerName: 'P',
      gameName: 'G',
      cardData: { header_image: 'https://cdn/header.jpg' },
      resources: resources({ imageDownloader: async () => cover }),
    })
    expect(pngSize(data)[0]).toBe(820)
  })
})
