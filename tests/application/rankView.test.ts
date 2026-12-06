import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { RankViewService, lookupTopGameId, parseRankPeriod } from '../../src/application/views/rankView.js'
import { RankingService } from '../../src/application/ranking/rankingService.js'
import { MonitorState } from '../../src/application/state/monitorState.js'
import { FontBook } from '../../src/infrastructure/render/canvas.js'
import { createCapturingLogger, createFakeClock } from '../helpers/harness.js'
import type { RankRow } from '../../src/application/ranking/rankingService.js'

function createHarness(now = new Date(2026, 8, 12, 12, 0)) {
  const state = new MonitorState()
  const { clock } = createFakeClock()
  clock.nowDate = () => now
  clock.nowSeconds = () => Math.trunc(now.getTime() / 1000)
  const { logger } = createCapturingLogger()
  const ranking = new RankingService({ clock, logger })
  const persistence = { saveRankPush: vi.fn(async () => {}) }
  const sent: { target: unknown; elements: readonly { type: string }[] }[] = []
  const regular = 'C:/Windows/Fonts/msyh.ttc'
  const bold = 'C:/Windows/Fonts/msyhbd.ttc'
  const view = new RankViewService({
    state,
    ranking,
    clock,
    logger,
    persistence,
    steam: {
      fetchPlayerStatusesBatch: async (ids) => new Map(ids.map((sid) => [sid, { name: 'SteamName', avatarfull: 'http://a' }])),
      getChineseGameName: async (gameid, name) => String(gameid) === '730' ? '反恐精英2' : name || '未知游戏',
    },
    displayName: (sid) => `bind-${sid}`,
    resources: {
      fonts: new FontBook(),
      regularFontPath: existsSync(regular) ? regular : null,
      boldFontPath: existsSync(bold) ? bold : null,
      dataDir: '.',
      imagesDir: resolve('assets/images'),
      logger,
    },
    messenger: { send: async (target, elements) => void sent.push({ target, elements }) },
    media: {
      getAvatarPath: async () => null,
      resolveAvatarFrame: async () => null,
      getCoverPath: async () => null,
    },
  })
  return { state, ranking, persistence, sent, view }
}

describe('RankViewTests (ported from test_rank_view.py)', () => {
  it('test_parse_rank_period', () => {
    expect(parseRankPeriod('')).toEqual({ days: 1, label: '今日' })
    expect(parseRankPeriod('week')).toEqual({ days: 7, label: '最近7天' })
    expect(parseRankPeriod('month')).toEqual({ days: 30, label: '最近30天' })
    expect(parseRankPeriod('3')).toEqual({ days: 3, label: '最近3天' })
    expect(parseRankPeriod('0')).toEqual({ days: 1, label: '最近1天' })
  })

  it('test_lookup_top_game_id_uses_offset_day', () => {
    const { ranking } = createHarness()
    const records = new Map([
      ['2026-09-11', new Map([['s1', new Map([['730', { name: 'CS2', minutes: 10 }]])]])],
      ['2026-09-12', new Map([['s1', new Map([['570', { name: 'Dota', minutes: 20 }]])]])],
    ])
    expect(lookupTopGameId(records, ranking, 's1', 'CS2', 1, -1)).toBe('730')
    expect(lookupTopGameId(records, ranking, 's1', 'Dota', 1, 0)).toBe('570')
  })

  it('test_enrich_fills_bind_name_and_top_game', async () => {
    const { ranking, view } = createHarness()
    ranking.loadPlayRecords({ '2026-09-12': { s1: { 730: { name: 'CS2', minutes: 40 } } } })
    const rows: RankRow[] = [{ sid: 's1', name: '', totalMinutes: 40, games: [{ name: 'CS2', minutes: 40, gameid: '730' }] }]

    await view.enrich(rows, { days: 1, baseDayOffset: 0 })

    expect(rows[0]!.name).toBe('bind-s1')
    expect((rows[0] as RankRow & { avatarUrl: string }).avatarUrl).toBe('http://a')
    expect((rows[0] as RankRow & { topGameId: string }).topGameId).toBe('730')
    expect(rows[0]!.games[0]!.name).toBe('反恐精英2')
  })

  it('test_configure_push_enables_group_and_global', async () => {
    const { state, persistence, view } = createHarness()
    expect(await view.configurePush('', '111')).toEqual({ message: '已开启本群每日排行榜自动推送。', shouldPush: false })
    expect(state.rankPushGroups).toEqual(['111'])
    expect(state.rankPushAll).toBe(false)
    expect((await view.configurePush('list', '111')).message).toContain('分群')
    expect(await view.configurePush('all', '111')).toEqual({ message: '已开启每日排行榜自动推送（全局排行）', shouldPush: false })
    expect(state.rankPushAll).toBe(true)
    expect((await view.configurePush('test', '111')).shouldPush).toBe(true)
    expect(await view.configurePush('del 111', '111')).toEqual({ message: '已关闭群 111 的每日排行榜推送。', shouldPush: false })
    expect(state.rankPushGroups).toEqual([])
    expect(persistence.saveRankPush).toHaveBeenCalledTimes(3)
  })

  it('test_configure_push_rejects_private_chat', async () => {
    const { state, view } = createHarness()
    expect(await view.configurePush('', 'default')).toEqual({ message: '请在群聊中开启排行榜推送。', shouldPush: false })
    expect(state.rankPushGroups).toEqual([])
  })

  it('test_configure_push_accepts_qq_official_group_openid', async () => {
    const { state, view } = createHarness()
    expect((await view.configurePush('', 'GROUP_OPENID_1')).message).toBe('已开启本群每日排行榜自动推送。')
    expect(state.rankPushGroups).toEqual(['GROUP_OPENID_1'])
    expect((await view.configurePush('del GROUP_OPENID_1', 'other')).message).toBe('已关闭群 GROUP_OPENID_1 的每日排行榜推送。')
    expect(state.rankPushGroups).toEqual([])
  })

  it('test_push_daily_skips_empty_and_sends_once_per_scope', async () => {
    const { state, sent, view } = createHarness()
    state.rankPushGroups = ['111', '222']
    state.notifyTargets.set('111', { platform: 'qq', selfId: 'bot', channelId: '111', guildId: null })
    state.notifyTargets.set('222', { platform: 'qq', selfId: 'bot', channelId: '222', guildId: null })
    const calls: (string | null | undefined)[] = []
    vi.spyOn(view, 'renderAggregated').mockImplementation(async (options) => {
      calls.push(options.groupId)
      return options.groupId === '111' ? null : Buffer.from('rank.png')
    })

    await view.pushDaily()

    expect(calls).toEqual(['111', '222'])
    expect(sent).toHaveLength(1)
    expect(sent[0]!.target).toEqual(state.notifyTargets.get('222'))
    expect(sent[0]!.elements.map((element) => element.type)).toEqual(['text', 'image'])
  })
})

describe('rank view extras', () => {
  it('renders an aggregated leaderboard as PNG', async () => {
    const { state, ranking, view } = createHarness()
    state.groupSteamIds.set('111', ['s1'])
    ranking.recordPlaytime('s1', '730', 'CS2', 40)
    const data = await view.renderAggregated({ days: 1, periodLabel: '今日', groupId: '111' })
    expect(data).not.toBeNull()
    expect(data!.subarray(1, 4).toString('ascii')).toBe('PNG')
  })

  it('returns null when there are no records', async () => {
    const { view } = createHarness()
    expect(await view.renderAggregated({ days: 1, periodLabel: '今日' })).toBeNull()
  })

  it('lists push mode and handles missing groups', async () => {
    const { view } = createHarness()
    expect((await view.configurePush('list')).message).toContain('当前未开启')
    expect((await view.configurePush('del 999')).message).toBe('群 999 未在推送列表中。')
  })
})
