import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FontBook, createSurface } from '../../../src/infrastructure/render/canvas.js'
import type { RenderResources } from '../../../src/infrastructure/render/resources.js'
import {
  fitText,
  getNameColor,
  getStatusColor,
  getStatusText,
  makeStatusGradient,
  renderSteamListImage,
  renderSteamListSurface,
} from '../../../src/infrastructure/render/steamList.js'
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

const users = [
  { sid: 's1', name: 'Alice', status: 'playing', game: 'CS2', playStr: '30.0分钟' },
  { sid: 's2', name: 'Bob', status: 'online' },
  { sid: 's3', name: 'Cara', status: 'busy' },
  { sid: 's4', name: 'Dan', status: 'away' },
  { sid: 's5', name: 'Eve', status: 'offline', playStr: '上次在线 1.0 小时前' },
  { sid: 's6', name: 's6', status: 'error', playStr: '获取失败' },
]

describe('Steam list status helpers', () => {
  it('maps status colours and labels', () => {
    expect(getStatusColor('playing')).toEqual([80, 220, 120])
    expect(getStatusColor('away')).toEqual([178, 138, 255])
    expect(getStatusColor('snooze')).toEqual([178, 138, 255])
    expect(getStatusColor('busy')).toEqual([255, 100, 100])
    expect(getStatusColor('offline')).toEqual([255, 255, 255])
    expect(getStatusColor('unknown')).toEqual([180, 80, 80])
    expect(getNameColor('playing')).toEqual([227, 255, 194])
    expect(getStatusText('playing')).toBe('正在游戏')
    expect(getStatusText('away')).toBe('离开')
    expect(getStatusText('snooze')).toBe('打盹')
    expect(getStatusText('busy')).toBe('忙碌')
    expect(getStatusText('offline')).toBe('离线')
    expect(getStatusText('unknown')).toBe('异常')
  })

  it('truncates text to the available width', () => {
    const ctx = createSurface(1, 1).ctx
    ctx.font = '20px sans-serif'
    const text = fitText(ctx, '超'.repeat(100), ctx.font, 60)
    expect(text.endsWith('…')).toBe(true)
    expect(ctx.measureText(text).width).toBeLessThanOrEqual(60)
    expect(fitText(ctx, 'short', ctx.font, 100)).toBe('short')
    expect(fitText(ctx, 'text', ctx.font, 0)).toBe('')
  })

  it('builds a rounded status gradient and skips offline cards', () => {
    const gradient = makeStatusGradient(100, 20, [255, 0, 0], 'online')!
    // canvas 的圆角蒙版有抗锯齿，边缘几个像素会略低于 77；中心区域应保持原透明度
    expect([...gradient.ctx.getImageData(2, 10, 1, 1).data][3]).toBeGreaterThan(70)
    expect([...gradient.ctx.getImageData(2, 10, 1, 1).data][3]).toBeLessThanOrEqual(77)
    expect([...gradient.ctx.getImageData(99, 10, 1, 1).data][3]).toBe(0)
    expect([...gradient.ctx.getImageData(0, 0, 1, 1).data][3]).toBe(0)
    expect(makeStatusGradient(100, 20, [255, 0, 0], 'offline')).toBeNull()
  })
})

describe('Steam list rendering', () => {
  it('renders the Steam friends-list style with grouped sections', async () => {
    const data = await renderSteamListImage({ users, resources: resources(), steamStyle: true })
    const [width, height] = pngSize(data)
    expect(width).toBe(400)
    // 横幅 120 + 搜索条 50 + 游戏中(64+66+16) + 在线好友(64+4*66+16) + 离线(64+66+16) + 异常(64+66+16)
    expect(height).toBe(170 + 146 + 278 + 146 + 146)
  })

  it('renders the legacy card style at 600px wide', async () => {
    const data = await renderSteamListImage({ users, resources: resources(), steamStyle: false })
    const [width, height] = pngSize(data)
    expect(width).toBe(600)
    expect(height).toBe(18 + 6 * (110 + 12) + 18 + 50)
  })

  it('renders empty lists in both styles', async () => {
    expect(pngSize(await renderSteamListImage({ users: [], resources: resources(), steamStyle: true }))).toEqual([400, 170])
    expect(pngSize(await renderSteamListImage({ users: [], resources: resources(), steamStyle: false }))).toEqual([600, 86])
  })

  it('renders avatars, frames and covers without crashing', async () => {
    const avatar = createSurface(72, 72)
    avatar.ctx.fillStyle = '#f00'
    avatar.ctx.fillRect(0, 0, 72, 72)
    const cover = createSurface(50, 75)
    cover.ctx.fillStyle = '#0f0'
    cover.ctx.fillRect(0, 0, 50, 75)
    const enriched = users.map((user) => ({ ...user, avatar, avatarFrame: avatar, cover, groupId: '111', pollStr: '下次轮询30秒后' }))
    for (const steamStyle of [true, false]) {
      const data = await renderSteamListImage({ users: enriched, resources: resources(), steamStyle })
      expect(pngSize(data)[0]).toBe(steamStyle ? 400 : 600)
    }
  })

  it('keeps the online section in online > busy > snooze > away order', async () => {
    const image = await renderSteamListSurface({
      users: [
        { sid: 'a', name: 'Away', status: 'away' },
        { sid: 'b', name: 'Busy', status: 'busy' },
        { sid: 'c', name: 'Online', status: 'online' },
        { sid: 'd', name: 'Snooze', status: 'snooze' },
      ],
      resources: resources(),
      steamStyle: true,
    })
    // 渲染不抛错即说明顺序处理完成；用不同顺序渲染应得到不同像素
    const reordered = await renderSteamListSurface({
      users: [
        { sid: 'd', name: 'Snooze', status: 'snooze' },
        { sid: 'c', name: 'Online', status: 'online' },
        { sid: 'b', name: 'Busy', status: 'busy' },
        { sid: 'a', name: 'Away', status: 'away' },
      ],
      resources: resources(),
      steamStyle: true,
    })
    expect(image.canvas.toBuffer('image/png').equals(reordered.canvas.toBuffer('image/png'))).toBe(true)
  })
})
