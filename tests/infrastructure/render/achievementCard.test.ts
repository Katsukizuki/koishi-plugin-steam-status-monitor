import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FontBook, createSurface } from '../../../src/infrastructure/render/canvas.js'
import type { RenderResources } from '../../../src/infrastructure/render/resources.js'
import {
  achievementPercent,
  fetchAchievementIcon,
  renderAchievementCard,
  renderAchievementCardSurface,
} from '../../../src/infrastructure/render/achievementCard.js'
import { silentLogger } from '../../../src/infrastructure/logging/logger.js'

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

const DETAILS = {
  first: { name: '初次冒险', description: '开始你的第一场游戏。', percent: 42.5, game_name: '测试游戏', icon: 'https://cdn/icon.png' },
  rare: { name: '稀有大奖'.repeat(20), description: '非常稀有的成就。', percent: 5.5, game_name: '测试游戏' },
}

describe('achievement card', () => {
  it('parses percentages and falls back to 未知', () => {
    expect(achievementPercent(42.53)).toEqual({ text: '42.5%', number: 42.53 })
    expect(achievementPercent('7.25')).toEqual({ text: '7.2%', number: 7.25 })
    expect(achievementPercent(null)).toEqual({ text: '未知', number: 0 })
    expect(achievementPercent('bad')).toEqual({ text: '未知', number: 0 })
  })

  it('renders a 420px-wide PNG with header progress and achievement cards', async () => {
    const data = await renderAchievementCard({
      achievementDetails: DETAILS,
      newAchievements: ['first', 'rare'],
      playerName: 'Alice',
      unlockedSet: new Set(['first']),
      resources: resources(),
      now: new Date(2026, 8, 2, 11, 26),
    })
    const [width, height] = pngSize(data)
    expect(width).toBe(420)
    expect(height).toBeGreaterThan(200)
  })

  it('renders an empty achievement list without crashing', async () => {
    const data = await renderAchievementCard({ achievementDetails: {}, newAchievements: [], resources: resources() })
    expect(pngSize(data)[0]).toBe(420)
  })

  it('skips missing detail entries but keeps rendering the rest', async () => {
    const data = await renderAchievementCard({
      achievementDetails: DETAILS,
      newAchievements: ['missing', 'first'],
      resources: resources(),
    })
    expect(pngSize(data)[0]).toBe(420)
  })

  it('uses supplied icons and the image downloader with fallback', async () => {
    const icon = createSurface(64, 64)
    icon.ctx.fillStyle = '#f00'
    icon.ctx.fillRect(0, 0, 64, 64)
    const data = await renderAchievementCard({
      achievementDetails: DETAILS,
      newAchievements: ['first'],
      icons: new Map([['first', icon]]),
      resources: resources(),
    })
    expect(pngSize(data)[0]).toBe(420)

    const downloaded = await fetchAchievementIcon(DETAILS.first!, resources({ imageDownloader: async () => icon }))
    expect(downloaded).not.toBeNull()
    expect(downloaded!.width).toBe(64)
  })

  it('falls back to the bundled avatar when icon download fails', async () => {
    const icon = await fetchAchievementIcon(DETAILS.first!, resources({ imageDownloader: async () => { throw new Error('down') } }))
    expect(icon).not.toBeNull()
    expect(icon!.width).toBe(64)
  })

  it('wraps long names and descriptions without expanding the width', async () => {
    const image = await renderAchievementCardSurface({
      achievementDetails: { long: { name: '超长成就名称'.repeat(50), description: '超长描述'.repeat(100), percent: 99 } },
      newAchievements: ['long'],
      resources: resources(),
    })
    expect(image.width).toBe(420)
    expect(image.height).toBeGreaterThan(200)
  })
})
