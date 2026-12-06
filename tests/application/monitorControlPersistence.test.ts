import { describe, expect, it, vi } from 'vitest'
import { createAdminHarness, groupTarget } from '../helpers/monitorHarness.js'
import { InMemoryMonitorStore, type StoredSnapshot } from '../../src/application/ports/store.js'
import { PersistenceCoordinator, isGroupStateStale } from '../../src/application/persistence/persistenceCoordinator.js'
import { RankingService } from '../../src/application/ranking/rankingService.js'
import { MonitorControlService } from '../../src/application/monitoring/monitorControlService.js'
import { createCapturingLogger } from '../helpers/harness.js'
import { MonitorState } from '../../src/application/state/monitorState.js'
import { SessionService } from '../../src/application/monitoring/sessionService.js'
import type { PlayerSnapshot } from '../../src/domain/types.js'

/** 对应原测试的 PluginStub；statuses 是启动时批量查询返回的玩家状态。 */
function createControlHarness(
  options: { groups?: Record<string, string[]>; statuses?: Record<string, PlayerSnapshot>; hasApiKey?: boolean } = {},
) {
  const harness = createAdminHarness({ groups: options.groups ?? { 111: ['s1'] }, running: [] })
  harness.state.notifyTargets.clear()
  harness.state.nextPollTime.set('111', new Map([['s1', 1]]))
  harness.state.pendingNotifications.set('111', [{ type: 'end', sid: 's1' }])
  const control = new MonitorControlService({
    state: harness.state,
    persistence: harness.persistence,
    sessions: harness.sessions,
    achievements: harness.achievements,
    hasApiKey: options.hasApiKey === false ? () => false : () => true,
    clock: harness.clock,
    steam: { fetchPlayerStatusesBatch: async () => new Map(Object.entries(options.statuses ?? {})) },
  })
  return { ...harness, control }
}

describe('MonitorControlService (ported from test_monitor_control.py)', () => {
  it('test_start_hydrates_sessions_with_skip_push', async () => {
    const harness = createControlHarness({ statuses: { s1: { gameid: '10', name: '玩家', gameextrainfo: 'Game' } } })
    const handle = vi.spyOn(harness.sessions, 'handle')

    const result = await harness.control.start('111', groupTarget('111'))

    expect(result).toEqual({ ok: true, code: 'started', message: '本群Steam状态监控启动完成喔！ヾ(≧ω≦)ゞ' })
    expect(harness.state.runningGroups.has('111')).toBe(true)
    expect(harness.state.groupMonitorEnabled.get('111')).toBe(true)
    expect(harness.state.notifyTargets.get('111')).toEqual(groupTarget('111'))
    expect(handle).toHaveBeenCalledTimes(1)
    expect(handle.mock.calls[0]!.slice(0, 4)).toEqual(['111', 's1', '10', harness.now()])
    expect(handle.mock.calls[0]![4]).toMatchObject({ skipPush: true, playerName: '玩家', currentGameName: 'Game' })
    // 静默水合：不产生任何新推送（队列里只有夹具预置的那一条）
    expect(harness.queuedTypes('111')).toEqual(['end'])
    expect(harness.state.ensureLastStates('111').get('s1')!.gameid).toBe('10')
  })

  it('test_start_rejects_private_chat_and_missing_watchlist', async () => {
    const harness = createControlHarness({ groups: { 111: [] } })

    const privateChat = await harness.control.start('default')
    expect(privateChat.ok).toBe(false)
    expect(privateChat.code).toBe('invalid_group')
    expect(privateChat.message).toBe('请在群聊中使用该命令，私聊无法启动群监控。')

    const empty = await harness.control.start('111')
    expect(empty.ok).toBe(false)
    expect(empty.code).toBe('empty_watchlist')
    expect(harness.state.runningGroups.size).toBe(0)
  })

  it('test_start_accepts_qq_official_group_openid', async () => {
    const harness = createControlHarness({ groups: { GROUP_OPENID_1: ['s1'] } })

    const result = await harness.control.start('GROUP_OPENID_1', groupTarget('GROUP_OPENID_1'))

    expect(result.ok).toBe(true)
    expect(result.code).toBe('started')
    expect(harness.state.notifyTargets.get('GROUP_OPENID_1')).toEqual(groupTarget('GROUP_OPENID_1'))
  })

  it('test_stop_clears_runtime_and_cancels_achievement_tasks', async () => {
    const harness = createControlHarness()
    harness.state.runningGroups.add('111')
    harness.state.groupMonitorEnabled.set('111', true)

    const result = await harness.control.stop('111')

    expect(result).toEqual({
      ok: true,
      code: 'stopped',
      message: '已为本群彻底关闭Steam监控，轮询已停止。使用 /steam on 可重新启动。',
    })
    expect(harness.state.runningGroups.has('111')).toBe(false)
    expect(harness.state.groupMonitorEnabled.get('111')).toBe(false)
    expect(harness.state.nextPollTime.has('111')).toBe(false)
    expect(harness.state.pendingNotifications.has('111')).toBe(false)
    expect(harness.achievements.cancelled).toEqual([{ groupId: '111' }])
    expect(harness.saveCount('switches')).toBe(1)
  })

  it('test_ensure_running_is_idempotent', async () => {
    const harness = createControlHarness()

    expect(harness.control.ensureRunning('111', groupTarget('111'))).toBe(true)
    expect(harness.control.ensureRunning('111', groupTarget('111'))).toBe(false)

    expect([...harness.state.runningGroups]).toEqual(['111'])
    // 投递目标的写入是异步排队的，等它落定再计数
    await harness.persistence.whenIdle()
    expect(harness.saveCount('notifyTargets')).toBe(1)
    expect(harness.state.groupLastStates.has('111')).toBe(true)
  })

  it('test_set_achievement_persists_switch', async () => {
    const harness = createControlHarness()

    const on = await harness.control.setAchievement('111', true)
    const off = await harness.control.setAchievement('111', false)

    expect(on).toEqual({ ok: true, code: 'achievement_on', message: '已为本群开启Steam成就推送。' })
    expect(off).toEqual({ ok: true, code: 'achievement_off', message: '已为本群关闭Steam成就推送。' })
    expect(harness.state.groupAchievementEnabled.get('111')).toBe(false)
    expect(harness.saveCount('switches')).toBe(2)
  })

  it('reports a missing API key, an already running group, and tolerates players missing from the response', async () => {
    const harness = createControlHarness({ statuses: {}, hasApiKey: false })

    const noKey = await harness.control.start('111')
    expect(noKey).toEqual({
      ok: false,
      code: 'missing_api_key',
      message: '未配置 Steam API Key，请先在插件配置中填写 steam_api_key。',
    })
    // 与原实现一致：开关在检查之前就已打开并保存
    expect(harness.state.groupMonitorEnabled.get('111')).toBe(true)
    expect(harness.saveCount('switches')).toBe(1)

    const keyed = createControlHarness({ statuses: {} })
    const started = await keyed.control.start('111')
    expect(started.ok).toBe(true)
    const again = await keyed.control.start('111')
    expect(again).toEqual({ ok: false, code: 'already_running', message: '本群Steam监控已在运行。' })
    // 没取到状态的玩家直接跳过，不建会话
    expect(keyed.sessions.get('111', 's1')).toBeNull()
  })
})

describe('PersistenceCoordinator', () => {
  function createPersistence(options: { interval?: number; now?: number; store?: InMemoryMonitorStore } = {}) {
    const state = new MonitorState()
    const { clock } = { clock: fakeClock(options.now ?? 1000) }
    const { logger } = createCapturingLogger()
    const store = options.store ?? new InMemoryMonitorStore()
    const ranking = new RankingService({ clock, logger })
    const sessions = new SessionService({
      state,
      settings: () => ({
        enableGameStartNotify: true,
        enableGameEndNotify: true,
        enableAchievementPoll: false,
        enableNetworkFluctuationNotify: false,
        notifyQuietHours: '0,0',
        gameFilterMode: '全部游戏',
        gameFilterIds: '',
      }),
      logger,
      recorder: ranking,
      enqueue: () => {},
      getNotifyTargets: () => [],
      sendText: async () => {},
      endGameTip: () => '',
    })
    const persistence = new PersistenceCoordinator({
      state,
      store,
      clock,
      logger,
      ranking,
      sessions,
      saveIntervalSeconds: options.interval ?? 300,
    })
    return { state, clock, store, ranking, sessions, persistence }
  }

  it('test_monitor_switch_roundtrip (ported from test_polling_loop.py::GroupSwitchPersistenceTests)', async () => {
    const first = createPersistence()
    first.state.groupMonitorEnabled.set('415912885', false)
    first.state.groupAchievementEnabled.set('415912885', true)

    await first.persistence.saveSwitches()
    expect(first.store.saves).toEqual(['switches'])

    const restored = createPersistence({ store: first.store })
    await restored.persistence.load()

    expect(restored.state.groupMonitorEnabled.get('415912885')).toBe(false)
    expect(restored.state.groupAchievementEnabled.get('415912885')).toBe(true)
  })

  it('test_is_group_state_stale_when_mtime_is_old (ported from test_stale_state.py)', async () => {
    const startup = 10_000
    expect(isGroupStateStale(startup - 7200, startup, startup + 1)).toBe(true)
    // 停机之前一小时内保存的，不算陈旧
    expect(isGroupStateStale(startup - 3600, startup, startup)).toBe(false)
    expect(isGroupStateStale(startup - 60, startup, startup)).toBe(false)
    // 没有存档的群不是陈旧群
    expect(isGroupStateStale(null, startup, startup)).toBe(false)

    const store = new InMemoryMonitorStore({
      groups: new Map([['111', ['s1']], ['222', ['s2']]]),
      playerStates: new Map([
        ['111', { states: new Map(), quitTimes: new Map(), recentGames: [], updatedAt: startup - 7200 }],
        ['222', { states: new Map(), quitTimes: new Map(), recentGames: [], updatedAt: startup - 30 }],
      ]),
    })
    await store.savePlayerState('111', { states: new Map(), quitTimes: new Map(), recentGames: [], updatedAt: startup - 7200 })
    await store.savePlayerState('222', { states: new Map(), quitTimes: new Map(), recentGames: [], updatedAt: startup - 30 })
    const { state, persistence } = createPersistence({ now: startup, store })

    await persistence.load()

    expect(state.startupStaleGroups.get('111')).toBe(true)
    expect(state.startupStaleGroups.has('222')).toBe(false)
  })

  it('restores lists, routes, targets, bindings, sessions, presence and ledgers on load', async () => {
    const target = groupTarget('111')
    const session = {
      sid: 's1',
      gameid: '730',
      startedAt: 900,
      state: 'playing' as const,
      groupId: '111',
      exitDeadline: null,
      exitedAt: null,
      closedAt: null,
      playerName: 'P',
      gameName: 'CS2',
      avatarUrl: 'https://cdn/a.jpg',
    }
    const store = new InMemoryMonitorStore({
      groups: new Map([['111', ['s1']], ['bad group', ['s9']]]),
      pushGroups: new Map([['s1', ['222']]]),
      monitorEnabled: new Map([['111', false]]),
      achievementEnabled: new Map([['111', true]]),
      notifyTargets: new Map([
        ['111', target],
        ['', target],
      ]),
      bindings: new Map([
        ['10001', { sid: 's1', nickname: '猫' }],
        ['broken', { sid: '', nickname: '' }],
      ]),
      presence: {
        onlineSince: new Map<string, number>([
          ['s1', 500],
          ['bad', 'nope' as unknown as number],
        ]),
        pending: new Map([['s2', { detectedAt: 1, deadline: 2, lastSeenOfflineAt: 1, onlineSince: null, onlineMinutes: null, name: 's2', avatarUrl: null }]]),
      },
      sessions: new Map([['111', new Map([['s1', session]])]]),
      settings: new Map([['rankPushHour', 9]]),
      rankPush: { groups: ['111'], all: true },
      ranking: {
        playRecords: { '2026-09-12': { s1: { 730: { name: 'CS2', minutes: 30 } } } },
        sessionRecords: { s1: [{ sessionId: 'x', gameid: '730', gameName: 'CS2', startTime: 1, endTime: 2, durationMin: 1, date: '2026-09-12', groupId: '111' }] },
      },
    })
    await store.savePlayerState('111', {
      states: new Map([['s1', { gameid: '730' }]]),
      quitTimes: new Map([['s1', new Map([['730', 5]])]]),
      recentGames: ['730'],
      updatedAt: 0,
    })
    store.saves.length = 0
    const { state, ranking, sessions, persistence } = createPersistence({ store })

    await persistence.load()

    expect([...state.groupSteamIds]).toEqual([['111', ['s1']]])
    expect(state.pushGroups.get('s1')).toEqual(['222'])
    expect(state.groupMonitorEnabled.get('111')).toBe(false)
    expect(state.groupAchievementEnabled.get('111')).toBe(true)
    expect([...state.notifyTargets]).toEqual([['111', target]])
    expect([...state.bindings]).toEqual([['10001', { sid: 's1', nickname: '猫' }]])
    expect([...state.presenceOnlineSince]).toEqual([['s1', 500]])
    expect(state.presencePendingOffline.get('s2')!.name).toBe('s2')
    expect(state.ensureLastStates('111').get('s1')).toEqual({ gameid: '730' })
    expect(state.ensureQuitTimes('111').get('s1')!.get('730')).toBe(5)
    expect(state.ensureRecentGames('111')).toEqual(['730'])
    expect(sessions.get('111', 's1')!.gameid).toBe('730')
    expect(state.settingsOverlay.get('rankPushHour')).toBe(9)
    expect(state.rankPushGroups).toEqual(['111'])
    expect(state.rankPushAll).toBe(true)
    expect(ranking.playRecordsView.get('2026-09-12')!.get('s1')!.get('730')!.minutes).toBe(30)
    expect(ranking.sessionRecordsView.get('s1')).toHaveLength(1)
    expect(state.lastSaveTime).toBe(1000)
    expect(state.dataDirty).toBe(false)
  })

  it('never overwrites storage after a failed load', async () => {
    const { store, persistence } = createPersistence()
    vi.spyOn(store, 'load').mockRejectedValue(new Error('database unavailable'))
    expect(await persistence.load()).toBe(false)
    await persistence.flushNow()
    await persistence.savePersistentData(true)
    expect(store.saves).toEqual([])
  })

  it('throttles saves: marks dirty inside the interval, writes everything once it elapsed', async () => {
    const { state, clock, store, persistence } = createPersistence({ now: 1000 })
    // 与启动流程一致：加载时把“上次落盘时刻”设为当前时刻
    await persistence.load()
    state.groupSteamIds.set('111', ['s1'])
    state.ensureLastStates('111').set('s1', { gameid: '730' })

    await persistence.savePersistentData()
    expect(state.dataDirty).toBe(true)
    expect(store.saves).toEqual([])

    clock.now = 1200
    await persistence.savePersistentData()
    expect(state.dataDirty).toBe(true)
    expect(store.saves).toEqual([])

    clock.now = 1300
    await persistence.savePersistentData()
    expect(state.dataDirty).toBe(false)
    expect(store.saves).toEqual(['playerState', 'sessions', 'presence', 'ranking'])
    expect(state.lastSaveTime).toBe(1300)
  })

  it('flushIfDue writes only when dirty and due; flushNow always writes', async () => {
    const { state, clock, store, persistence } = createPersistence({ now: 1000 })
    await persistence.load()

    await persistence.flushIfDue()
    expect(store.saves).toEqual([])

    state.dataDirty = true
    clock.now = 1200
    await persistence.flushIfDue()
    expect(store.saves).toEqual([])

    clock.now = 1300
    await persistence.flushIfDue()
    // 没有任何监控群，所以没有按群状态可写：会话、在线状态、排行账本
    expect(store.saves).toEqual(['sessions', 'presence', 'ranking'])
    expect(state.dataDirty).toBe(false)

    store.saves.length = 0
    await persistence.flushNow()
    expect(store.saves).toHaveLength(3)
  })

  it('saves presence immediately and separately from the throttled state', async () => {
    const { state, store, persistence } = createPersistence({ now: 1000 })
    state.presenceOnlineSince.set('s1', 900)

    persistence.savePresence()
    await persistence.whenIdle()

    expect(store.saves).toEqual(['presence'])
    const reloaded = await store.load()
    expect(reloaded.presence.onlineSince.get('s1')).toBe(900)
  })

  it('writes the immediate kinds in call order and keeps going after a failed write', async () => {
    const { state, store, persistence } = createPersistence({ now: 1000 })
    const broken = store.saveGroups.bind(store)
    let fail = true
    store.saveGroups = async (groups) => {
      if (fail) {
        fail = false
        throw new Error('disk full')
      }
      await broken(groups)
    }
    state.groupSteamIds.set('111', ['s1'])
    state.groupMonitorEnabled.set('111', false)

    await persistence.saveGroups()
    await persistence.saveSwitches()
    await persistence.saveGroups()

    expect(store.saves).toEqual(['switches', 'groups'])
    expect((await store.load()).groups.get('111')).toEqual(['s1'])
  })

  it('refuses to initialize an unreadable store without marking empty data as saved', async () => {
    const { state, persistence } = createPersistence({
      store: {
        load: async () => {
          throw new Error('locked')
        },
      } as unknown as InMemoryMonitorStore,
    })

    expect(await persistence.load()).toBe(false)

    expect(state.groupSteamIds.size).toBe(0)
    expect(state.lastSaveTime).toBe(0)
  })

  it('stores the raw snapshot type it promises', async () => {
    const snapshot: StoredSnapshot = await new InMemoryMonitorStore().load()
    expect(snapshot.ranking).toEqual({ playRecords: null, sessionRecords: null })
  })
})

function fakeClock(startSeconds: number) {
  const clock = {
    now: startSeconds,
    nowSeconds: () => clock.now,
    nowMs: () => clock.now * 1000,
    monotonicMs: () => clock.now * 1000,
    nowDate: () => new Date(clock.now * 1000),
    sleep: async () => {},
  }
  return clock
}
