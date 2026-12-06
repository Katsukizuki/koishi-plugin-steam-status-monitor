import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createAbortError } from '../../src/application/ports/clock.js'
import { createCapturingLogger, createFakeClock, createScriptedTransport, type ScriptedResponse } from '../helpers/harness.js'
import { SteamCoverCache } from '../../src/infrastructure/steam/covers.js'

const DAY = 24 * 3600
const NOW = 1_700_000_000
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const HEADER = 'https://cdn.example.com/steam/apps/570/570_header.jpg'

const appdetails = (gid: string, headerImage: string | null) => ({
  body: { [gid]: headerImage === null ? { success: true, data: {} } : { success: true, data: { header_image: headerImage } } },
})
const image = (body: Buffer = JPEG) => ({ status: 200, body })

describe('SteamCoverCache', () => {
  let dataDir: string
  let coverPath: string
  let coverDir: string

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'steam-monitor-covers-'))
    coverDir = join(dataDir, 'covers')
    coverPath = join(coverDir, '570.jpg')
  })

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true })
  })

  function createCache(script: ScriptedResponse[]) {
    const { transport, requests } = createScriptedTransport(script)
    const { clock } = createFakeClock()
    clock.nowSeconds = () => NOW
    const { logger, lines } = createCapturingLogger()
    const cache = new SteamCoverCache({ dataDir, transport, clock, logger })
    return { cache, requests, lines }
  }

  const seedCover = (ageSeconds: number, content = 'old') => {
    mkdirSync(coverDir, { recursive: true })
    writeFileSync(coverPath, content)
    const stamp = new Date((NOW - ageSeconds) * 1000)
    utimesSync(coverPath, stamp, stamp)
  }

  const requestLabels = (requests: { url: string }[]) =>
    requests.map((request) => {
      const url = new URL(request.url)
      return url.pathname === '/api/appdetails' ? `appdetails:${url.searchParams.get('l')}` : `image:${url.pathname.split('/').pop()}`
    })

  it('downloads the capsule for a game that has no local cover yet', async () => {
    const { cache, requests, lines } = createCache([appdetails('570', HEADER), image()])

    const path = await cache.getGameCoverUrl('570')

    expect(path).toBe(coverPath)
    expect(readFileSync(coverPath)).toEqual(JPEG)
    expect(cache.directory).toBe(coverDir)
    expect(requestLabels(requests)).toEqual(['appdetails:schinese', 'image:570_capsule_184x69.jpg'])
    expect(new URL(requests[1]!.url).href).toBe('https://cdn.example.com/steam/apps/570/570_capsule_184x69.jpg')
    expect(new URL(requests[0]!.url).origin).toBe('https://store.steampowered.com')
    expect(requests.every((request) => request.timeoutMs === 10000)).toBe(true)
    expect(lines).toEqual([])
  })

  it('keeps a header image url that has no _header.jpg suffix as the download target', async () => {
    const modern = 'https://shared.example.com/store_item_assets/steam/apps/570/header.jpg?t=1700000000'
    const { cache, requests } = createCache([appdetails('570', modern), image()])

    expect(await cache.getGameCoverUrl(570)).toBe(coverPath)
    expect(requests[1]!.url).toBe(modern)
  })

  it('moves on to the next language after a non-200 answer or a payload without header_image', async () => {
    const { cache, requests, lines } = createCache([
      { status: 404, body: '' },
      appdetails('570', null),
      appdetails('570', HEADER),
      image(),
    ])

    expect(await cache.getGameCoverUrl('570')).toBe(coverPath)

    expect(requestLabels(requests)).toEqual(['appdetails:schinese', 'appdetails:japanese', 'appdetails:en', 'image:570_capsule_184x69.jpg'])
    expect(lines).toEqual([
      'warn | 获取游戏封面API失败: HTTP 404 (gameid=570, lang=schinese)',
      'info | 未找到游戏封面字段 header_image (gameid=570, lang=japanese)，API返回data: {}',
    ])
  })

  it('gives up with null when every language and image download fails, leaving no files behind', async () => {
    const { cache, requests, lines } = createCache([
      appdetails('570', HEADER),
      { status: 403, body: '' },
      appdetails('570', HEADER),
      { status: 500, body: '' },
      appdetails('570', HEADER),
      { status: 404, body: '' },
    ])

    expect(await cache.getGameCoverUrl('570')).toBeNull()

    expect(requests).toHaveLength(6)
    expect(readdirSync(coverDir)).toEqual([])
    expect(lines).toEqual([
      'warn | 封面图片下载失败: HTTP 403 url=https://cdn.example.com/steam/apps/570/570_capsule_184x69.jpg (gameid=570, lang=schinese)',
      'warn | 封面图片下载失败: HTTP 500 url=https://cdn.example.com/steam/apps/570/570_capsule_184x69.jpg (gameid=570, lang=japanese)',
      'warn | 封面图片下载失败: HTTP 404 url=https://cdn.example.com/steam/apps/570/570_capsule_184x69.jpg (gameid=570, lang=en)',
    ])
  })

  it('falls back to the local cover when downloading fails', async () => {
    seedCover(40 * DAY)
    const { cache, requests, lines } = createCache([
      appdetails('570', HEADER),
      { status: 500, body: '' },
      appdetails('570', HEADER),
      { status: 500, body: '' },
      appdetails('570', HEADER),
      { status: 500, body: '' },
    ])

    expect(await cache.getGameCoverUrl('570')).toBe(coverPath)
    expect(readFileSync(coverPath, 'utf8')).toBe('old')
    expect(requests).toHaveLength(6)
    expect(lines).toHaveLength(3)
  })

  it('reuses a local cover that is younger than 30 days without any request', async () => {
    seedCover(29 * DAY + 3600)

    const { cache, requests } = createCache([])

    expect(await cache.getGameCoverUrl('570')).toBe(coverPath)
    expect(requests).toHaveLength(0)
  })

  it('refreshes a local cover that is older than 30 days', async () => {
    seedCover(30 * DAY + 60)

    const { cache, requests } = createCache([appdetails('570', HEADER), image()])

    expect(await cache.getGameCoverUrl('570')).toBe(coverPath)
    expect(readFileSync(coverPath)).toEqual(JPEG)
    expect(requests).toHaveLength(2)
  })

  it('refreshes even a young local cover when forceUpdate is set', async () => {
    seedCover(60)

    const { cache, requests } = createCache([appdetails('570', HEADER), image(Buffer.from('new'))])

    expect(await cache.getGameCoverUrl('570', true)).toBe(coverPath)
    expect(readFileSync(coverPath, 'utf8')).toBe('new')
    expect(requests).toHaveLength(2)
  })

  it('stops at a malformed appdetails payload and keeps the old cover', async () => {
    seedCover(40 * DAY)
    const { cache, requests, lines } = createCache([{ body: { '570': null } }, appdetails('570', HEADER), image()])

    expect(await cache.getGameCoverUrl('570')).toBe(coverPath)
    expect(readFileSync(coverPath, 'utf8')).toBe('old')
    expect(requests).toHaveLength(1)
    expect(lines).toEqual(["warn | 获取/缓存游戏封面异常: 'NoneType' object has no attribute 'get' (gameid=570)"])
  })

  it('refuses ids that are not plain numbers and sends nothing for an empty id', async () => {
    const { cache, requests } = createCache([])

    expect(await cache.getGameCoverUrl('../../etc/passwd')).toBeNull()
    expect(await cache.getGameCoverUrl('570.jpg')).toBeNull()
    expect(await cache.getGameCoverUrl('')).toBeNull()
    expect(await cache.getGameCoverUrl(0)).toBeNull()
    expect(await cache.getGameCoverUrl(null)).toBeNull()
    expect(requests).toHaveLength(0)
    expect(existsSync(join(dataDir, 'etc'))).toBe(false)
  })

  it('rejects with the AbortError instead of falling back when the caller aborts', async () => {
    seedCover(40 * DAY)
    const { cache } = createCache([{ error: createAbortError() }])

    await expect(cache.getGameCoverUrl('570')).rejects.toMatchObject({ name: 'AbortError' })
    expect(existsSync(coverPath)).toBe(true)
  })
})
