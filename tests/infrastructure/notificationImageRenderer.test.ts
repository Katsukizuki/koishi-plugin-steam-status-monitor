import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NotificationImageRenderer } from '../../src/infrastructure/render/notificationImageRenderer.js'
import { FontBook } from '../../src/infrastructure/render/canvas.js'
import { createCapturingLogger } from '../helpers/harness.js'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function createRenderer() {
  const dataDir = await mkdtemp(join(tmpdir(), 'steam-notification-render-'))
  directories.push(dataDir)
  const { logger, lines } = createCapturingLogger()
  const media = {
    getAvatarPath: vi.fn(async () => null),
    resolveAvatarFrame: vi.fn(async () => null),
    getCoverPath: vi.fn(async () => null),
    getHorizontalCoverPath: vi.fn(async () => null),
  }
  const steam = {
    getGameNames: vi.fn(async (_gameid: unknown, fallback?: string | null) => ({ zh: fallback ?? '游戏', en: fallback ?? 'Game' })),
    getGameOnlineCount: vi.fn(async () => 123),
  }
  const renderer = new NotificationImageRenderer({
    resources: {
      fonts: new FontBook(),
      regularFontPath: null,
      boldFontPath: null,
      dataDir,
      imagesDir: join(dataDir, 'images'),
      logger,
    },
    media,
    steam,
    version: 'test',
  })
  return { renderer, media, steam, lines }
}

const expectPng = (png: Buffer | null): void => {
  expect(png).not.toBeNull()
  expect(png!.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
}

describe('NotificationImageRenderer', () => {
  it('renders presence cards with camelCase notification payloads', async () => {
    const { renderer, media } = await createRenderer()
    expectPng(await renderer.render({
      type: 'online', sid: '76561198000000001', name: '玩家', avatarUrl: 'https://example.com/a.jpg', eventTime: 1_760_000_000,
    }))
    expect(media.getAvatarPath).toHaveBeenCalledWith('76561198000000001', 'https://example.com/a.jpg', { signal: undefined })
  })

  it('renders start and end cards without local media', async () => {
    const { renderer, steam } = await createRenderer()
    expectPng(await renderer.render({
      type: 'start', sid: 's1', name: '玩家', gameid: '730', game: 'CS2', status: { avatarfull: 'https://example.com/a.jpg' },
    }))
    expectPng(await renderer.render({
      type: 'end', sid: 's1', name: '玩家', gameid: '730', game: 'CS2', quitTime: 1_760_000_000,
      durationMin: 65, tipText: '提示', avatarUrl: null,
    }))
    expect(steam.getGameOnlineCount).toHaveBeenCalledTimes(1)
  })

  it('skips owned cards explicitly marked render=false', async () => {
    const { renderer } = await createRenderer()
    expect(await renderer.render({ type: 'owned', sid: 's1', name: '玩家', gameid: '730', game: 'CS2', render: false })).toBeNull()
  })

  it('renders batch and detailed owned cards', async () => {
    const { renderer } = await createRenderer()
    expectPng(await renderer.render({
      type: 'owned_batch', sid: 's1', name: '玩家', items: [{ appid: '730', name: 'CS2' }],
      page: 1, pages: 1, ownedCount: 2, addedCount: 1, pageSize: 8,
    }))
    expectPng(await renderer.render({
      type: 'owned', sid: 's1', name: '玩家', gameid: '730', game: 'CS2', ownedCount: 2,
      cardData: { name: 'Counter-Strike 2', header_image: '', short_description: '描述' },
    }))
  })

  it('returns null and logs when rendering fails', async () => {
    const { renderer, steam, lines } = await createRenderer()
    steam.getGameNames.mockRejectedValue(new Error('boom'))
    expect(await renderer.render({ type: 'start', sid: 's1', name: '玩家', gameid: '730' })).toBeNull()
    expect(lines.some((line) => line.includes('渲染失败'))).toBe(true)
  })
})
