import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FontBook, createSurface } from '../../../src/infrastructure/render/canvas.js'
import type { RenderResources } from '../../../src/infrastructure/render/resources.js'
import {
  MAX_GAMES_PER_PLAYER,
  drawSegmentBar,
  formatHours,
  prepareDisplayGames,
  renderRankImage,
  splitSegmentWidths,
  truncateText,
} from '../../../src/infrastructure/render/rank.js'
import { silentLogger } from '../../../src/infrastructure/logging/logger.js'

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

describe('SegmentWidthTests (ported from test_rank_render.py)', () => {
  it('test_single_game_takes_all_pixels', () => expect(splitSegmentWidths([10], 50)).toEqual([50]))
  it('test_proportional_split_is_exact', () => expect(splitSegmentWidths([5, 3, 2], 100)).toEqual([50, 30, 20]))
  it('test_thirty_games_with_full_width', () => expect(splitSegmentWidths(new Array(30).fill(1), 30)).toEqual(new Array(30).fill(1)))
  it('test_thirty_games_with_tiny_width', () => {
    const widths = splitSegmentWidths(new Array(30).fill(1), 5)
    expect(widths.reduce((a, b) => a + b, 0)).toBe(5)
    expect(widths.every((width) => width >= 0)).toBe(true)
    expect(widths.filter((width) => width === 1)).toHaveLength(5)
  })
  it('test_zero_width_returns_all_zero', () => expect(splitSegmentWidths([3, 2], 0)).toEqual([0, 0]))
  it('test_zero_minutes_returns_all_zero', () => expect(splitSegmentWidths([0, 0], 40)).toEqual([0, 0]))
  it('test_widths_are_monotonic_when_minutes_descend', () => {
    const widths = splitSegmentWidths([100, 60, 30, 9, 1], 137)
    expect(widths).toEqual([...widths].sort((a, b) => b - a))
  })
})

describe('SegmentDrawTests (ported from test_rank_render.py)', () => {
  const draw = (games: { name: string; minutes: number }[], maxTotal: number, width = 312) => {
    const ctx = createSurface(400, 40).ctx
    return drawSegmentBar(ctx, 10, 10, width, 7, games, games.map(() => [10, 20, 30] as const), maxTotal)
  }

  it('test_multi_game_segments_are_non_negative_and_exact', () => {
    const { fillWidth, segments } = draw([{ name: 'A', minutes: 900 }, { name: 'B', minutes: 1 }], 1000)
    expect(segments.reduce((sum, item) => sum + item.width, 0)).toBe(fillWidth)
    expect(segments.every((item) => item.width >= 0)).toBe(true)
    expect(segments[0]!.x0).toBe(10)
    expect(segments[segments.length - 1]!.x1).toBe(10 + fillWidth)
    for (let index = 1; index < segments.length; index++) expect(segments[index]!.x0).toBe(segments[index - 1]!.x1)
  })

  it('test_thirty_short_games_do_not_crash', () => {
    const games = Array.from({ length: 30 }, (_, index) => ({ name: `G${index}`, minutes: 1 }))
    const { fillWidth, segments } = draw(games, 1000)
    expect(fillWidth).toBeGreaterThan(0)
    expect(segments.reduce((sum, item) => sum + item.width, 0)).toBe(fillWidth)
    expect(segments.every((item) => item.width >= 0)).toBe(true)
  })

  it('test_fill_width_zero_returns_no_segments', () => {
    const result = draw([{ name: 'A', minutes: 1 }], 1e9)
    expect(result.fillWidth).toBe(0)
    expect(result.segments).toEqual([])
    expect(result.total).toBeGreaterThan(0)
  })

  it('test_zero_minute_game_keeps_exact_total', () => {
    const { fillWidth, segments } = draw([{ name: 'A', minutes: 10 }, { name: 'B', minutes: 0 }], 10)
    expect(segments.reduce((sum, item) => sum + item.width, 0)).toBe(fillWidth)
    expect(segments[1]!.width).toBe(0)
  })
})

describe('DisplayGamesTests (ported from test_rank_render.py)', () => {
  it('test_truncates_and_merges_overflow', () => {
    const games = Array.from({ length: 20 }, (_, index) => ({ name: `G${index}`, minutes: 100 - index }))
    const prepared = prepareDisplayGames(games)
    expect(prepared).toHaveLength(MAX_GAMES_PER_PLAYER + 1)
    expect(prepared[prepared.length - 1]!.name.startsWith('其他')).toBe(true)
    expect(prepared[prepared.length - 1]!.minutes).toBe(games.slice(MAX_GAMES_PER_PLAYER).reduce((sum, game) => sum + game.minutes, 0))
  })

  it('test_filters_zero_and_does_not_mutate_input', () => {
    const games = [{ name: 'A', minutes: 0 }, { name: 'B', minutes: 5 }]
    const prepared = prepareDisplayGames(games)
    expect(prepared.map((item) => item.name)).toEqual(['B'])
    expect(games[0]!.name).toBe('A')
  })
})

describe('RankRenderSmokeTests (ported from test_rank_render.py)', () => {
  it('test_small_render_returns_png', async () => {
    const rankData = Array.from({ length: 3 }, (_, index) => ({
      sid: `s${index}`,
      name: `P${index}`,
      totalMinutes: 600 - index,
      avatarUrl: null,
      games: Array.from({ length: 3 }, (_, gameIndex) => ({ name: `G${gameIndex}`, minutes: Math.max(1, 60 - gameIndex) })),
    }))
    const data = await renderRankImage({ rankData, periodLabel: '最近7天', resources: resources() })
    expect(data.subarray(1, 4).toString('ascii')).toBe('PNG')
    expect(pngSize(data)[0]).toBe(680)
    expect(pngSize(data)[1]).toBeGreaterThan(0)
  })

  it('test_twenty_five_players_with_thirty_games_stay_bounded', async () => {
    const rankData = Array.from({ length: 25 }, (_, index) => {
      const games = Array.from({ length: 30 }, (_, gameIndex) => ({ name: `G${gameIndex}`, minutes: 100 - gameIndex }))
      return { sid: `s${index}`, name: `P${index}`, totalMinutes: games.reduce((sum, game) => sum + game.minutes, 0), avatarUrl: null, games }
    })
    const data = await renderRankImage({ rankData, periodLabel: '最近30天', resources: resources() })
    const [width, height] = pngSize(data)
    expect(width).toBe(680)
    expect(height).toBeLessThanOrEqual(11200)
    expect(width * height).toBeLessThanOrEqual(8_000_000)
  })
})

describe('rank rendering extras', () => {
  it('renders an empty leaderboard at 680×200', async () => {
    const data = await renderRankImage({ rankData: [], periodLabel: '今日', resources: resources() })
    expect(pngSize(data)).toEqual([680, 200])
  })

  it('formats hours and minutes and truncates names by width', () => {
    expect(formatHours(30)).toBe('30min')
    expect(formatHours(90)).toBe('1.5h')
    const ctx = createSurface(1, 1).ctx
    ctx.font = '20px sans-serif'
    const text = truncateText(ctx, '超'.repeat(100), ctx.font, 60)
    expect(text.endsWith('…')).toBe(true)
    expect(ctx.measureText(text).width).toBeLessThanOrEqual(60)
    expect(truncateText(ctx, ['first', 'second'], ctx.font, 200)).toBe('first')
  })

  it('renders avatars, frames and covers when supplied', async () => {
    const avatar = createSurface(72, 72)
    avatar.ctx.fillStyle = '#f00'
    avatar.ctx.fillRect(0, 0, 72, 72)
    const cover = createSurface(150, 70)
    cover.ctx.fillStyle = '#0f0'
    cover.ctx.fillRect(0, 0, 150, 70)
    const data = await renderRankImage({
      rankData: [{ sid: 's1', name: 'P', totalMinutes: 60, avatar, avatarFrame: avatar, cover, topGameId: '1', games: [{ name: 'G', minutes: 60 }] }],
      periodLabel: '今日',
      resources: resources(),
    })
    expect(pngSize(data)[0]).toBe(680)
  })
})
