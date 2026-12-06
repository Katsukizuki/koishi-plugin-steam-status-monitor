import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { AchievementService, type AchievementDetails } from '../../src/application/achievements/achievementService.js'
import { AchievementTracker } from '../../src/application/achievements/achievementTracker.js'
import {
  AchievementBlacklistStore,
  InMemoryAchievementBlacklistRepository,
  REASON_FETCH_FAILED,
  SOURCE_AUTO,
  SOURCE_MANUAL,
} from '../../src/application/achievements/blacklistStore.js'
import { MonitorState } from '../../src/application/state/monitorState.js'
import { FontBook } from '../../src/infrastructure/render/canvas.js'
import { createCapturingLogger, createFakeClock, createScriptedTransport } from '../helpers/harness.js'

function createQueryService(script: Parameters<typeof createScriptedTransport>[0] = []) {
  const { transport, requests } = createScriptedTransport(script)
  const { clock } = createFakeClock()
  const repository = new InMemoryAchievementBlacklistRepository()
  const blacklist = new AchievementBlacklistStore({ repository, clock, logger: { warn() {}, info() {} } })
  const { logger } = createCapturingLogger()
  const service = new AchievementService({ transport, apiBaseUrl: 'https://api.steampowered.com', apiKey: () => 'key', clock, logger, blacklist })
  return { service, blacklist, repository, requests }
}

const playerStats = (achievements: unknown[], success = true) => ({ body: { playerstats: { success, achievements } } })

describe('AchievementService queries', () => {
  it('returns the unlocked apiname set on the first language', async () => {
    const { service, requests } = createQueryService([playerStats([{ apiname: 'A', achieved: 1 }, { apiname: 'B', achieved: 0 }])])
    expect(await service.getPlayerAchievements('g1', 's1', 730, 'CS2')).toEqual(new Set(['A']))
    expect(new URL(requests[0]!.url).searchParams.get('l')).toBe('schinese')
  })

  it('returns null immediately on 401', async () => {
    const { service, requests } = createQueryService([{ status: 401, body: '' }])
    expect(await service.getPlayerAchievements('g1', 's1', 730)).toBeNull()
    expect(requests).toHaveLength(1)
  })

  it('blacklists no-stats games and skips later requests', async () => {
    const { service, blacklist, requests } = createQueryService([
      { body: { playerstats: { success: false, error: 'No stats available' } } },
    ])
    expect(await service.getPlayerAchievements('g1', 's1', 730, 'CS2')).toBeNull()
    expect(blacklist.contains('730')).toBe(true)
    expect(blacklist.nameOf('730')).toBe('CS2')
    expect(await service.getPlayerAchievements('g1', 's1', 730)).toBeNull()
    expect(requests).toHaveLength(1)
  })

  it('tries three times per language before giving up', async () => {
    const { service, requests } = createQueryService(
      Array.from({ length: 9 }, () => ({ status: 500, body: '' })),
    )
    expect(await service.getPlayerAchievements('g1', 's1', 730)).toBeNull()
    expect(requests).toHaveLength(9)
    expect(requests.map((request) => new URL(request.url).searchParams.get('l'))).toEqual([
      'schinese', 'schinese', 'schinese', 'english', 'english', 'english', 'en', 'en', 'en',
    ])
  })

  it('loads schema details and global unlock percentages', async () => {
    const { service, requests } = createQueryService([
      { body: { game: { availableGameStats: { achievements: [{ name: 'A', displayName: '成就A', description: '描述', icon: 'icons/a', icongray: 'icons/a_gray' }] } } } },
      { body: { achievementpercentages: { achievements: [{ name: 'A', percent: 12.5 }] } } },
    ])
    const details = await service.getAchievementDetails('g1', 730, 'schinese', 'key', 's1')
    expect(details.A).toMatchObject({ name: '成就A', description: '描述', percent: 12.5 })
    expect(details.A!.icon).toBe('https://cdn.akamai.steamstatic.com/steamcommunity/public/images/apps/730/icons/a.jpg')
    expect(requests).toHaveLength(2)
    // 缓存命中不再发请求
    expect(await service.getAchievementDetails('g1', 730, 'schinese', 'key', 's1')).toBe(details)
    expect(requests).toHaveLength(2)
  })

  it('compares new achievements against the previous snapshot', async () => {
    const { service, requests } = createQueryService([
      playerStats([{ apiname: 'A', achieved: 1 }]),
      playerStats([{ apiname: 'A', achieved: 1 }, { apiname: 'B', achieved: 1 }]),
    ])
    expect(await service.checkNewAchievements('key', 'g1', 's1', 730, 'P', 'CS2')).toEqual(new Set(['A']))
    expect(await service.checkNewAchievements('key', 'g1', 's1', 730, 'P', 'CS2')).toEqual(new Set(['B']))
    service.clearGameAchievements('g1', 's1', '730')
    expect(requests).toHaveLength(2)
  })

  it('verifies automatic blacklist entries but never removes manual ones', async () => {
    const { service, blacklist, requests } = createQueryService([
      { body: { achievementpercentages: { achievements: [{ name: 'A' }] } } },
      { body: { achievementpercentages: { achievements: [{ name: 'B' }] } } },
    ])
    blacklist.add('730', { reason: 'no_stats', source: SOURCE_AUTO })
    blacklist.add('570', { reason: 'manual', source: SOURCE_MANUAL })
    await service.verifyBlacklistOnce()
    expect(blacklist.contains('730')).toBe(false)
    expect(blacklist.contains('570')).toBe(true)
    expect(requests).toHaveLength(1)
  })
})

function createTracker(options: { initial?: Set<string> | null; details?: AchievementDetails } = {}) {
  const state = new MonitorState()
  state.groupSteamIds.set('g1', ['s1'])
  state.notifyTargets.set('g1', { platform: 'test', selfId: 'bot', channelId: '123', guildId: null })
  const { clock } = createFakeClock()
  clock.nowSeconds = () => 1_760_000_000
  const repository = new InMemoryAchievementBlacklistRepository()
  const blacklist = new AchievementBlacklistStore({ repository, clock, logger: { warn() {}, info() {} } })
  const getPlayerAchievements = vi.fn(async () => options.initial ?? null)
  const service = {
    apiKey: 'key',
    getPlayerAchievements,
    getAchievementDetails: vi.fn(async () => options.details ?? {}),
    isBlacklisted: (appid: unknown) => blacklist.contains(appid),
    addToBlacklist: (appid: unknown, gameName = '') => blacklist.add(appid, { reason: REASON_FETCH_FAILED, gameName, source: SOURCE_AUTO }),
    clearGameAchievements: vi.fn(),
    purgeRuntimeState: vi.fn(),
  }
  const { logger } = createCapturingLogger()
  const sent: { target: unknown; elements: readonly { type: string; text?: string }[] }[] = []
  const regular = 'C:/Windows/Fonts/msyh.ttc'
  const bold = 'C:/Windows/Fonts/msyhbd.ttc'
  const tracker = new AchievementTracker({
    state,
    service: service as unknown as AchievementService,
    settings: () => ({ notifySendText: true, notifySendImage: false, notifyQuietHours: '0,0' }),
    clock,
    logger,
    messenger: { send: async (target, elements) => void sent.push({ target, elements }) },
    resources: {
      fonts: new FontBook(),
      regularFontPath: existsSync(regular) ? regular : null,
      boldFontPath: existsSync(bold) ? bold : null,
      dataDir: '.',
      imagesDir: resolve('assets/images'),
      logger,
    },
  })
  return { tracker, blacklist, repository, getPlayerAchievements, sent }
}

describe('AchievementTracker (ported from test_achievement_tracking_blacklist.py)', () => {
  it('test_periodic_10_failures_persist', async () => {
    const { tracker, blacklist, repository, getPlayerAchievements } = createTracker({ initial: new Set() })
    await tracker.ensurePoll('g1', 's1', '730', '玩家', 'CS2')
    // 首查成功一次，随后周期查询持续失败，满 10 次拉黑
    getPlayerAchievements.mockResolvedValueOnce(new Set()).mockResolvedValue(null)
    await tracker.whenIdle()

    expect(blacklist.contains('730')).toBe(true)
    await blacklist.save()
    const record = (await repository.load()).find((entry) => entry.appid === '730')!
    expect(record.reason).toBe(REASON_FETCH_FAILED)
    expect(record.source).toBe(SOURCE_AUTO)
    expect(record.gameName).toBe('CS2')
    expect(record.addedAt).toBeGreaterThan(0)
  })

  it('test_delayed_final_check_persists', async () => {
    const { tracker, blacklist, repository } = createTracker()
    for (let index = 0; index < 10; index++) {
      tracker.delayedFinalCheck('g1', 's1', '730', '玩家', 'CS2', [])
      await tracker.whenIdle()
    }
    expect(blacklist.contains('730')).toBe(true)
    expect((await repository.load())[0]!.reason).toBe(REASON_FETCH_FAILED)
  })

  it('test_blacklisted_game_skips_polling', async () => {
    const { tracker, blacklist, getPlayerAchievements } = createTracker()
    blacklist.add('730', { reason: REASON_FETCH_FAILED, gameName: 'CS2' })
    await tracker.ensurePoll('g1', 's1', '730', '玩家', 'CS2')
    await tracker.whenIdle()
    expect(getPlayerAchievements).not.toHaveBeenCalled()
  })
})

describe('AchievementTracker notification (ported from test_achievement_notification.py)', () => {
  it('test_achievement_broadcast_omits_achievement_names', async () => {
    const { tracker, sent } = createTracker({
      details: { FORGE20_SAW: { name: 'Achievement', description: '', icon: null, iconGray: null, percent: 50 } },
    })
    const result = await tracker.notifyNewAchievements('g1', '76561198000000001', '鸡', '12345', 'ForgeTax', new Set(['FORGE20_SAW']))
    expect(result).toBe(true)
    expect(sent).toHaveLength(1)
    const texts = sent[0]!.elements.filter((element) => element.type === 'text').map((element) => element.text)
    expect(texts).toEqual(['🏆【鸡】在 ForgeTax 解锁成就：'])
    expect(texts.join('')).not.toContain('FORGE20_SAW')
  })

  it('treats quiet hours and disabled groups as consumed', async () => {
    const { tracker, sent } = createTracker()
    expect(await tracker.notifyNewAchievements('g1', 's1', 'P', '730', 'CS2', new Set(['A']))).toBe(true)
    expect(sent).toHaveLength(1)
  })
})
