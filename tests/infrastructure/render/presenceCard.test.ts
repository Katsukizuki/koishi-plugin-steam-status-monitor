import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildDetailText,
  buildStatusText,
  fitUserName,
  formatClock,
  renderPresenceCard,
} from '../../../src/infrastructure/render/presenceCard.js'
import { FontBook, createSurface, toPng } from '../../../src/infrastructure/render/canvas.js'
import { PRESENCE_CARD_STYLE } from '../../../src/infrastructure/render/statusCard.js'
import type { RenderResources } from '../../../src/infrastructure/render/resources.js'
import { silentLogger } from '../../../src/infrastructure/logging/logger.js'
import type { MediaCache } from '../../../src/infrastructure/assets/media.js'

function pngSize(data: Buffer): [number, number] {
  expect(data.subarray(1, 4).toString('ascii')).toBe('PNG')
  return [data.readUInt32BE(16), data.readUInt32BE(20)]
}

const fontPath = (bold: boolean): string | null => {
  const path = bold ? 'C:/Windows/Fonts/msyhbd.ttc' : 'C:/Windows/Fonts/msyh.ttc'
  return existsSync(path) ? path : null
}

function resources(overrides: Partial<RenderResources> = {}): RenderResources {
  return {
    fonts: new FontBook(),
    regularFontPath: fontPath(false),
    boldFontPath: fontPath(true),
    dataDir: tmpdir(),
    imagesDir: resolve('assets/images'),
    logger: silentLogger,
    ...overrides,
  }
}

const media = (avatar: string | null = null, frame: string | null = null): Pick<MediaCache, 'getAvatarPath' | 'resolveAvatarFrame'> => ({
  getAvatarPath: async () => avatar,
  resolveAvatarFrame: async () => frame,
})

describe('PresenceCardTextTests (ported from test_presence_card.py)', () => {
  it('test_online_status_text', () => {
    expect(buildStatusText('online', null)).toBe('已上线')
  })

  it('test_offline_status_text_with_duration', () => {
    expect(buildStatusText('offline', 133)).toBe('已离线 · 本次在线 2.2小时')
  })

  it('test_offline_status_text_without_duration', () => {
    expect(buildStatusText('offline', null)).toBe('已离线')
  })

  it('test_detail_text_for_online_uses_start_label', () => {
    const text = buildDetailText('online', 1_700_000_000, new Date(2026, 0, 1, 12, 0))
    expect(text.startsWith('在线开始 ')).toBe(true)
    expect(text).toContain(':')
  })

  it('test_detail_text_for_offline_uses_offline_label', () => {
    const text = buildDetailText('offline', 1_700_000_000, new Date(2026, 0, 1, 12, 0))
    expect(text.startsWith('离线时间 ')).toBe(true)
    expect(text).toContain(':')
  })

  it('test_detail_text_missing_time_is_empty', () => {
    expect(buildDetailText('online', null)).toBe('')
    expect(buildDetailText('offline', 'bad')).toBe('')
    expect(buildDetailText('offline', undefined)).toBe('')
    expect(buildDetailText('offline', '')).toBe('')
  })

  it('test_card_style_uses_requested_font_sizes', () => {
    // 512×192 最终像素：状态行 20px、详情行 12px
    expect(PRESENCE_CARD_STYLE.statusFontSize).toBe(20)
    expect(PRESENCE_CARD_STYLE.detailFontSize).toBe(12)
  })
})

describe('PresenceCardTimeFormatTests (ported from test_presence_card.py)', () => {
  const at = (year: number, month: number, day: number, hour: number, minute: number) => new Date(year, month - 1, day, hour, minute)

  it('test_same_day_shows_clock_only', () => {
    expect(formatClock(Math.trunc(at(2026, 11, 8, 6, 13).getTime() / 1000), at(2026, 11, 8, 15, 0))).toBe('06:13')
  })

  it('test_cross_day_same_year_adds_date', () => {
    expect(formatClock(Math.trunc(at(2026, 11, 7, 23, 58).getTime() / 1000), at(2026, 11, 8, 0, 1))).toBe('11-07 23:58')
  })

  it('test_cross_year_adds_full_date', () => {
    expect(formatClock(Math.trunc(at(2025, 12, 31, 23, 58).getTime() / 1000), at(2026, 1, 1, 0, 1))).toBe('2025-12-31 23:58')
  })

  it('test_missing_name_falls_back_to_steamid', () => {
    expect(fitUserName('', '76561198000000000')).toBe('76561198000000000')
  })

  it('test_long_name_is_truncated', () => {
    const text = fitUserName('超'.repeat(80), 'sid')
    expect(Array.from(text)).toHaveLength(12)
    expect(text.endsWith('…')).toBe(true)
  })
})

describe('PresenceCardRenderTests (ported from test_presence_card.py)', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'steam-monitor-presence-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const render = (kind: 'online' | 'offline', options: { name?: string; avatar?: string | null; frame?: string | null; onlineMinutes?: number } = {}) =>
    renderPresenceCard({
      steamid: 's1',
      playerName: options.name ?? '测试玩家',
      kind,
      avatarUrl: null,
      onlineMinutes: options.onlineMinutes,
      eventTime: 1_700_000_000,
      version: '9.9.9',
      resources: resources({ dataDir: dir }),
      media: media(options.avatar ?? null, options.frame ?? null),
    })

  it('test_online_card_png_contract', async () => {
    const data = await render('online')
    expect(pngSize(data)).toEqual([512, 192])
  })

  it('test_offline_card_with_duration_png_contract', async () => {
    const data = await render('offline', { onlineMinutes: 133 })
    expect(pngSize(data)).toEqual([512, 192])
  })

  it('test_asset_errors_still_produce_card', async () => {
    const failing: Pick<MediaCache, 'getAvatarPath' | 'resolveAvatarFrame'> = {
      getAvatarPath: async () => {
        throw new Error('network down')
      },
      resolveAvatarFrame: async () => {
        throw new Error('network down')
      },
    }
    const data = await renderPresenceCard({
      steamid: 's1',
      playerName: '测试玩家',
      kind: 'offline',
      onlineMinutes: 10,
      eventTime: 1_700_000_000,
      resources: resources({ dataDir: dir }),
      media: failing,
    })
    expect(pngSize(data)).toEqual([512, 192])
  })

  it('test_corrupt_cached_avatar_still_produces_card', async () => {
    const corrupt = join(dir, 's1.jpg')
    writeFileSync(corrupt, 'not an image')
    const data = await render('online', { avatar: corrupt })
    expect(pngSize(data)).toEqual([512, 192])
  })

  it('test_missing_name_renders_with_steamid', async () => {
    const data = await render('online', { name: '' })
    expect(pngSize(data)).toEqual([512, 192])
  })

  it('composes a real avatar and frame without writing temporary files', async () => {
    const avatar = createSurface(8, 8)
    avatar.ctx.fillStyle = '#f00'
    avatar.ctx.fillRect(0, 0, 8, 8)
    const frame = createSurface(8, 8)
    frame.ctx.fillStyle = '#00f'
    frame.ctx.fillRect(0, 0, 8, 8)
    const avatarPath = join(dir, 'avatar.png')
    const framePath = join(dir, 'frame.png')
    writeFileSync(avatarPath, toPng(avatar))
    writeFileSync(framePath, toPng(frame))

    const data = await render('online', { avatar: avatarPath, frame: framePath })

    expect(pngSize(data)).toEqual([512, 192])
    // 合成过程只在内存里进行，不产生临时文件
    expect(readdirSync(dir).sort()).toEqual(['avatar.png', 'frame.png'])
  })
})
