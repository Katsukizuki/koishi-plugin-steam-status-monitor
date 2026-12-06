import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  BORDER_COLOR,
  HEADER_HEIGHT,
  PADDING,
  ROW_HEIGHT,
  TABLE_WIDTH,
  TITLE_HEIGHT,
  FOOTER_HEIGHT,
  cleanName,
  fitText,
  formatTime,
  reasonColor,
  reasonLabel,
  renderAchievementBlacklistImage,
  type BlacklistEntry,
} from '../../../src/infrastructure/render/achievementBlacklist.js'
import { FontBook, createSurface } from '../../../src/infrastructure/render/canvas.js'
import type { RenderResources } from '../../../src/infrastructure/render/resources.js'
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
const entries = (count: number, name = 'Game', reason = 'no_stats', addedAt = 1_700_000_000): BlacklistEntry[] =>
  Array.from({ length: count }, (_, index) => [
    String(1000 + index),
    { game_name: name, added_at: addedAt, reason, source: 'auto' },
  ])

/** 读取 PNG 像素：@napi-rs/canvas 的 loadImage 可以直接读 Buffer。 */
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

describe('AchievementBlacklistRenderTests (ported from test_achievement_blacklist_render.py)', () => {
  it('test_small_list_uses_single_column', async () => {
    const image = await pixels(renderAchievementBlacklistImage(entries(10), '', resources()))
    expect(image.width).toBe(TABLE_WIDTH + PADDING * 2)
    expect(image.height).toBeGreaterThan(HEADER_HEIGHT + 10 * ROW_HEIGHT)
  })

  it('test_large_list_stays_single_column', async () => {
    const small = await pixels(renderAchievementBlacklistImage(entries(5), '', resources()))
    const large = await pixels(renderAchievementBlacklistImage(entries(86), '', resources()))
    expect(small.width).toBe(large.width)
    expect(large.width).toBe(TABLE_WIDTH + PADDING * 2)
    expect(large.height).toBeGreaterThan(small.height)
    expect(large.height - small.height).toBe((86 - 5) * ROW_HEIGHT)
  })

  it('test_row_separators_present', async () => {
    const image = await pixels(renderAchievementBlacklistImage(entries(5), '', resources()))
    let hits = 0
    for (let y = 0; y < image.height - 60; y++) {
      if (image.at(40, y).every((value, index) => value === BORDER_COLOR[index])) hits++
    }
    expect(hits).toBeGreaterThanOrEqual(7)
  })

  it('test_long_name_truncated_within_column', async () => {
    const image = await pixels(
      renderAchievementBlacklistImage(entries(3, '这是一个非常非常非常长的中文游戏名称用于测试截断效果是否生效'), '', resources()),
    )
    for (let y = 60; y < image.height - 60; y++) {
      for (let x = image.width - 20; x < image.width; x++) expect(image.at(x, y)).toEqual([24, 32, 44])
    }
  })

  it('test_unknown_name_and_time_rendered', async () => {
    const image = await pixels(
      renderAchievementBlacklistImage([['730', { game_name: '', added_at: 0, reason: 'legacy', source: 'legacy' }]], '', resources()),
    )
    const colors = new Set<string>()
    for (let y = HEADER_HEIGHT + 58; y < HEADER_HEIGHT + 58 + ROW_HEIGHT; y++) {
      for (let x = PADDING; x < PADDING + TABLE_WIDTH; x++) colors.add(image.at(x, y).join(','))
    }
    expect(colors.size).toBeGreaterThan(3)
  })
})

describe('achievement blacklist helpers', () => {
  it('maps reason codes to labels and colours', () => {
    expect(reasonLabel('no_stats')).toBe('无成就统计')
    expect(reasonLabel('fetch_failed_10x')).toBe('当天失败10次')
    expect(reasonLabel('manual')).toBe('手动添加')
    expect(reasonLabel('legacy')).toBe('历史遗留')
    expect(reasonLabel('custom')).toBe('custom')
    expect(reasonLabel('')).toBe('未知')
    expect(reasonColor('manual')).toEqual([164, 208, 7])
    expect(reasonColor('custom')).toEqual([143, 152, 160])
  })

  it('cleans names and formats unknown or invalid times', () => {
    expect(cleanName('  A\nB|C  ')).toBe('A B／C')
    expect(cleanName('')).toBe('名称未知')
    expect(formatTime(0)).toEqual({ text: '时间未知', unknown: true })
    expect(formatTime('bad')).toEqual({ text: '时间未知', unknown: true })
    const date = new Date(2026, 8, 2, 11, 26)
    expect(formatTime(Math.trunc(date.getTime() / 1000))).toEqual({ text: '2026-09-02 11:26', unknown: false })
  })

  it('truncates text by pixel width with an ellipsis', () => {
    const ctx = createSurface(1, 1).ctx
    ctx.font = '20px sans-serif'
    const fitted = fitText(ctx, '超'.repeat(100), ctx.font, 60)
    expect(fitted.endsWith('…')).toBe(true)
    expect(ctx.measureText(fitted).width).toBeLessThanOrEqual(60)
    expect(fitText(ctx, 'short', ctx.font, 100)).toBe('short')
    expect(fitText(ctx, '', ctx.font, 0)).toBe('')
  })

  it('renders a title suffix and a valid PNG', () => {
    const data = renderAchievementBlacklistImage(entries(1), '测试', resources())
    expect(data.subarray(1, 4).toString('ascii')).toBe('PNG')
    expect(pngSize(data)).toEqual([TABLE_WIDTH + PADDING * 2, TITLE_HEIGHT + HEADER_HEIGHT + ROW_HEIGHT + FOOTER_HEIGHT + PADDING])
  })
})
