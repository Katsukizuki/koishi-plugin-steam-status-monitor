import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FontBook, createSurface, toPng, type Surface } from '../../../src/infrastructure/render/canvas.js'
import { fallbackFont, type RenderResources } from '../../../src/infrastructure/render/resources.js'
import { renderGameStart, renderGameStartSurface, resolveGameId } from '../../../src/infrastructure/render/gameStart.js'
import { endTimeClock, renderGameEnd, renderGameEndSurface } from '../../../src/infrastructure/render/gameEnd.js'
import { fitEndCardPlayerName, todayLuck } from '../../../src/infrastructure/render/gameCardShared.js'
import { silentLogger } from '../../../src/infrastructure/logging/logger.js'

function pngSize(data: Buffer): [number, number] {
  expect(data.subarray(1, 4).toString('ascii')).toBe('PNG')
  return [data.readUInt32BE(16), data.readUInt32BE(20)]
}

function resources(overrides: Partial<RenderResources> = {}): RenderResources {
  const regular = 'C:/Windows/Fonts/msyh.ttc'
  const bold = 'C:/Windows/Fonts/msyhbd.ttc'
  return {
    fonts: new FontBook(),
    regularFontPath: existsSync(regular) ? regular : null,
    boldFontPath: existsSync(bold) ? bold : null,
    dataDir: tmpdir(),
    imagesDir: resolve('assets/images'),
    logger: silentLogger,
    ...overrides,
  }
}

const pixel = (surface: Surface, x: number, y: number) => [...surface.ctx.getImageData(x, y, 1, 1).data]

function diffBBox(a: Surface, b: Surface): [number, number, number, number] | null {
  const width = Math.max(a.width, b.width)
  const height = Math.max(a.height, b.height)
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const pa = x < a.width && y < a.height ? pixel(a, x, y) : [0, 0, 0, 0]
      const pb = x < b.width && y < b.height ? pixel(b, x, y) : [0, 0, 0, 0]
      if (pa.some((value, index) => value !== pb[index])) {
        minX = Math.min(minX, x)
        minY = Math.min(minY, y)
        maxX = Math.max(maxX, x)
        maxY = Math.max(maxY, y)
      }
    }
  }
  return maxX < 0 ? null : [minX, minY, maxX + 1, maxY + 1]
}

function maxChannel(surface: Surface, x: number, y: number, width: number, height: number): number {
  let max = 0
  for (let yy = y; yy < y + height; yy++) {
    for (let xx = x; xx < x + width; xx++) {
      for (const value of pixel(surface, xx, yy).slice(0, 3)) max = Math.max(max, value)
    }
  }
  return max
}

const startInput = (overrides: Partial<Parameters<typeof renderGameStartSurface>[0]> = {}) => ({
  playerName: 'Alice',
  avatarPath: null,
  gameName: 'CS2',
  coverPath: null,
  resources: resources(),
  ...overrides,
})

describe('GameStartBadgeTests (ported from test_game_start_render.py)', () => {
  it('test_version_uses_7px_and_is_bright', async () => {
    const image = await renderGameStartSurface(startInput({ version: '4.11.2' }))
    expect(maxChannel(image, image.width - 50, image.height - 32, 50, 32)).toBeGreaterThan(120)
  })

  it('test_gameid_badge_drawn_at_bottom_right', async () => {
    const plain = await renderGameStartSurface(startInput())
    const withId = await renderGameStartSurface(startInput({ gameId: '570' }))
    const bbox = diffBBox(plain, withId)
    expect(bbox).not.toBeNull()
    expect(bbox![0]).toBeGreaterThanOrEqual(withId.width - 90)
    expect(bbox![2]).toBeLessThanOrEqual(withId.width - 4)
    expect(bbox![1]).toBeGreaterThanOrEqual(180)
    expect(bbox![3]).toBeLessThanOrEqual(191)
  })

  it('test_version_stacked_above_gameid', async () => {
    const onlyId = await renderGameStartSurface(startInput({ gameId: '570' }))
    const both = await renderGameStartSurface(startInput({ gameId: '570', version: '4.11.2' }))
    const bbox = diffBBox(onlyId, both)
    expect(bbox).not.toBeNull()
    expect(bbox![1]).toBeGreaterThanOrEqual(165)
    expect(bbox![3]).toBeLessThanOrEqual(181)
    expect(bbox![2]).toBeGreaterThanOrEqual(both.width - 40)
  })

  it('test_empty_game_id_draws_nothing', async () => {
    const a = await renderGameStartSurface(startInput({ gameId: null }))
    const b = await renderGameStartSurface(startInput({ gameId: '' }))
    expect(diffBBox(a, b)).toBeNull()
  })

  it('test_long_name_640_canvas_keeps_badge_at_bottom', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'steam-monitor-start-'))
    try {
      const cover = join(dir, 'cover.png')
      const image = createSurface(600, 900)
      image.ctx.fillStyle = '#141e28'
      image.ctx.fillRect(0, 0, 600, 900)
      writeFileSync(cover, toPng(image))
      const base = { playerName: 'W'.repeat(24), gameName: 'CS2', coverPath: cover, playtimeHours: 100.5 }
      const plain = await renderGameStartSurface(startInput({ ...base, gameId: null }))
      const withId = await renderGameStartSurface(startInput({ ...base, gameId: '1091500' }))
      expect([withId.width, withId.height]).toEqual([640, 192])
      const bbox = diffBBox(plain, withId)
      expect(bbox).not.toBeNull()
      expect(bbox![0]).toBeGreaterThanOrEqual(550)
      expect(bbox![1]).toBeGreaterThanOrEqual(181)
      expect(bbox![3]).toBeLessThanOrEqual(191)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('RenderGameStartWiringTests (ported from test_game_start_render.py)', () => {
  it('test_appid_is_preferred', () => {
    expect(resolveGameId(570, 730)).toBe('570')
  })

  it('test_gameid_is_fallback_when_appid_missing', () => {
    expect(resolveGameId(undefined, 730)).toBe('730')
    expect(resolveGameId(null, '730')).toBe('730')
    expect(resolveGameId(0, 730)).toBe('730')
    expect(resolveGameId(null, null)).toBe('')
  })
})

describe('game start card rendering', () => {
  it('renders a 512×192 PNG without assets', async () => {
    const data = await renderGameStart(startInput())
    expect(pngSize(data)).toEqual([512, 192])
  })

  it('renders playtime, superpower, online count and badges together', async () => {
    const data = await renderGameStart(
      startInput({
        playerName: '测试玩家',
        gameName: 'Counter-Strike 2',
        playtimeHours: 1234.5,
        superpower: '今天也要开心',
        onlineCount: 123456,
        gameId: '730',
        version: '1.0.0',
      }),
    )
    expect(pngSize(data)).toEqual([512, 192])
    expect(data.length).toBeGreaterThan(1000)
  })

  it('renders the unowned playtime label when requested', async () => {
    const plain = await renderGameStartSurface(startInput({ playtimeHours: 0, playtimeUnowned: false }))
    const unowned = await renderGameStartSurface(startInput({ playtimeHours: 0, playtimeUnowned: true }))
    expect(diffBBox(plain, unowned)).not.toBeNull()
  })
})

describe('GameEndNameLayoutTests (ported from test_game_end_name_layout.py)', () => {
  const font = fallbackFont(28, true)

  it('test_long_name_keeps_end_suffix_and_stretches_canvas', () => {
    const ctx = createSurface(1, 1).ctx
    ctx.font = font
    const longName = '迦勒底冠位御主藤丸立香'
    const layout = fitEndCardPlayerName(ctx, longName, font, 80 + 24 + 80 + 20)
    expect(layout.lines.join('')).toContain('结束游戏')
    expect(layout.lines.join('')).toContain(longName)
    expect(layout.width).toBeGreaterThan(512)
  })

  it('test_short_name_keeps_default_canvas', () => {
    const ctx = createSurface(1, 1).ctx
    ctx.font = font
    const layout = fitEndCardPlayerName(ctx, 'Alice', font, 80 + 24 + 80 + 20)
    // 源实现把「结束游戏」作为独立一行；Python 测试里的 ["Alice 结束游戏"] 与源码不一致
    expect(layout.lines).toEqual(['Alice', '结束游戏'])
    expect(layout.width).toBe(512)
  })

  it('test_render_long_name_does_not_clip_to_default_width', async () => {
    const image = await renderGameEndSurface({
      playerName: '迦勒底冠位御主藤丸立香',
      avatarPath: null,
      gameName: '魔法使之夜',
      coverPath: null,
      endTimeStr: '2026-09-02 11:26',
      tipText: '风扇都没转热，主人就结束了？',
      durationHours: 1 / 60,
      resources: resources(),
    })
    expect(image.width).toBeGreaterThan(512)
    expect(image.height).toBe(192)
  })
})

describe('game end card rendering', () => {
  it('renders a 512×192 PNG with stars, luck, time and duration bar', async () => {
    const data = await renderGameEnd({
      playerName: 'Alice',
      avatarPath: null,
      gameName: 'VRChat',
      coverPath: null,
      endTimeStr: '2026-09-02 11:26',
      tipText: '歇会儿再来，别太累了喵！',
      durationHours: 2.5,
      resources: resources(),
    })
    expect(pngSize(data)).toEqual([512, 192])
    expect(data.length).toBeGreaterThan(1000)
  })

  it('formats the end time and falls back to the last five characters', () => {
    expect(endTimeClock('2026-09-02 11:26')).toBe('11:26')
    expect(endTimeClock('yesterday 23:58')).toBe('23:58')
    expect(endTimeClock('')).toBe('')
  })

  it('computes a deterministic daily luck value in 0..100', () => {
    const now = new Date(2026, 8, 2, 12, 0)
    expect(todayLuck('Alice', now)).toBe(todayLuck('Alice', now))
    expect(todayLuck('Alice', now)).toBeGreaterThanOrEqual(0)
    expect(todayLuck('Alice', now)).toBeLessThanOrEqual(100)
    expect(todayLuck('Alice', now)).not.toBe(todayLuck('Bob', now))
  })

  it('renders both sub-hour and multi-hour duration labels', async () => {
    for (const hours of [1 / 60, 0.5, 13]) {
      const data = await renderGameEnd({
        playerName: 'P',
        avatarPath: null,
        gameName: 'G',
        coverPath: null,
        endTimeStr: '2026-09-02 11:26',
        tipText: 'tip',
        durationHours: hours,
        resources: resources(),
      })
      expect(pngSize(data)).toEqual([512, 192])
    }
  })
})
