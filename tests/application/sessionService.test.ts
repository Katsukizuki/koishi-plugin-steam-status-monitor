import { describe, expect, it, vi } from 'vitest'
import {
  FLUCTUATION_TEXT,
  type AchievementHooks,
  type PlayRecorder,
  type SessionSettings,
  SessionService,
} from '../../src/application/monitoring/sessionService.js'
import { MonitorState, sessionKey } from '../../src/application/state/monitorState.js'
import type { SessionDumpEntry } from '../../src/application/ports/store.js'
import type { NotificationItem } from '../../src/application/state/notificationItem.js'
import type { NotifyTarget } from '../../src/domain/notifyTarget.js'
import { endGameTip } from '../../src/domain/sessionQuit.js'
import { createCapturingLogger } from '../helpers/harness.js'

const DEFAULT_SETTINGS: SessionSettings = {
  enableGameStartNotify: true,
  enableGameEndNotify: true,
  enableAchievementPoll: false,
  enableNetworkFluctuationNotify: false,
  notifyQuietHours: '0,0',
  gameFilterMode: '全部游戏',
  gameFilterIds: '',
}

const TARGET: NotifyTarget = { platform: 'onebot', selfId: 'bot', channelId: '10001', guildId: null }

function createHarness(options: { settings?: Partial<SessionSettings>; achievements?: AchievementHooks | null; targets?: NotifyTarget[] } = {}) {
  const state = new MonitorState()
  const settings: SessionSettings = { ...DEFAULT_SETTINGS, ...options.settings }
  const playtime: [string, string, string, number][] = []
  const sessions: { sid: string; gameid: string; gameName: string; startTime: number; endTime: number | null; durationMin: number; groupId: string }[] = []
  const recorder: PlayRecorder = {
    recordClosed(sid, gameid, gameName, startTime, endTime, durationMin, groupId) {
      sessions.push({ sid, gameid, gameName, startTime, endTime, durationMin, groupId })
      playtime.push([sid, gameid, gameName, durationMin])
    },
  }
  const queue = new Map<string, NotificationItem[]>()
  const sent: { target: NotifyTarget; text: string }[] = []
  const service = new SessionService({
    state,
    settings: () => settings,
    logger: createCapturingLogger().logger,
    recorder,
    enqueue: (groupId, items) => queue.set(groupId, [...(queue.get(groupId) ?? []), ...items]),
    getNotifyTargets: () => options.targets ?? [],
    sendText: async (target, text) => {
      sent.push({ target, text })
    },
    endGameTip: () => 'tip',
    achievements: options.achievements ?? null,
  })
  return { state, service, playtime, sessions, queue, sent, settings }
}

describe('SessionService (ported from test_session_service.py)', () => {
  it('test_switch_records_previous_session_immediately', async () => {
    const { service, playtime, queue } = createHarness()
    await service.handle('g1', 's1', 'A', 1000, { playerName: 'P', currentGameName: 'GameA' })
    await service.handle('g1', 's1', 'B', 1600, { playerName: 'P', currentGameName: 'GameB' })

    expect(playtime).toEqual([['s1', 'A', 'GameA', 10]])
    expect(service.get('g1', 's1')!.gameid).toBe('B')
    expect(service.startedAt('g1', 's1', 'B')).toBe(1600)
    expect(service.startedAt('g1', 's1', 'A')).toBeNull()
    expect(queue.get('g1')!.map((item) => item.type)).toEqual(['start', 'end', 'start'])
  })

  it('test_exit_then_resume_does_not_record', async () => {
    const { service, playtime } = createHarness()
    await service.handle('g1', 's1', 'A', 1000, { playerName: 'P', currentGameName: 'GameA' })
    await service.handle('g1', 's1', null, 1100, { playerName: 'P' })
    expect(service.get('g1', 's1')!.state).toBe('confirming_exit')

    await service.handle('g1', 's1', 'A', 1200, { playerName: 'P', currentGameName: 'GameA' })

    expect(playtime).toEqual([])
    expect(service.get('g1', 's1')!.state).toBe('playing')
    expect(service.startedAt('g1', 's1', 'A')).toBe(1000)
  })

  it('test_tick_due_closes_expired_exit', async () => {
    const { service, playtime } = createHarness()
    await service.handle('g1', 's1', 'A', 1000, { playerName: 'P', currentGameName: 'GameA' })
    await service.handle('g1', 's1', null, 1100, { playerName: 'P' })

    await service.tickDue(1279)
    expect(playtime).toEqual([])
    await service.tickDue(1280)
    expect(playtime).toEqual([['s1', 'A', 'GameA', 100 / 60]])
    expect(service.get('g1', 's1')).toBeNull()
  })

  it('test_dump_and_load_roundtrip', async () => {
    const { state, service } = createHarness()
    state.sessions.set(sessionKey('g1', 's1'), {
      sid: 's1',
      gameid: 'A',
      startedAt: 1000,
      state: 'playing',
      groupId: 'g1',
      exitDeadline: null,
      exitedAt: null,
      closedAt: null,
    })
    state.sessionMeta.set(sessionKey('g1', 's1'), { playerName: 'P', gameName: 'GameA', avatarUrl: 'http://a' })

    const payload = service.dump()
    const other = createHarness()
    other.service.load(payload)

    const loaded = other.service.get('g1', 's1')!
    expect(loaded.state).toBe('playing')
    expect(loaded.startedAt).toBe(1000)
    expect(other.state.sessionMeta.get(sessionKey('g1', 's1'))!.playerName).toBe('P')
    expect(other.state.sessionMeta.get(sessionKey('g1', 's1'))!.avatarUrl).toBe('http://a')
  })

  it('skips closed sessions when dumping and tolerates incomplete entries when loading', async () => {
    const { state, service } = createHarness()
    state.sessions.set(sessionKey('g1', 'gone'), {
      sid: 'gone',
      gameid: 'A',
      startedAt: 1,
      state: 'closed',
      groupId: 'g1',
      exitDeadline: null,
      exitedAt: null,
      closedAt: 2,
    })
    const entry: SessionDumpEntry = {
      sid: 's1',
      gameid: 'A',
      startedAt: 1000,
      state: 'playing',
      groupId: 'g1',
      exitDeadline: null,
      exitedAt: null,
      closedAt: null,
      playerName: '',
      gameName: '',
      avatarUrl: null,
    }
    const payload = new Map([
      [
        'g1',
        new Map([
          ['s1', entry],
          ['no-game', { ...entry, sid: 'no-game', gameid: '' }],
          ['no-start', { ...entry, sid: 'no-start', startedAt: 0 }],
          ['shut', { ...entry, sid: 'shut', state: 'closed' as const }],
        ]),
      ],
    ])

    expect(service.dump().size).toBe(0)
    service.load(payload)

    expect([...state.sessions.keys()]).toEqual([sessionKey('g1', 's1')])
    expect(state.sessionMeta.get(sessionKey('g1', 's1'))).toEqual({ playerName: 's1', gameName: '未知游戏', avatarUrl: undefined })
    service.load(null)
    expect(state.sessions.size).toBe(0)
  })
})

describe('SessionService (ported from test_confirm_quit.py)', () => {
  it('test_close_is_idempotent_for_same_session', async () => {
    const { service, playtime } = createHarness()
    await service.handle('g1', 's1', 'A', 1000, { playerName: 'P', currentGameName: 'GameA' })
    await service.handle('g1', 's1', 'B', 1600, { playerName: 'P', currentGameName: 'GameB' })
    const first = [...playtime]

    await service.handle('g1', 's1', 'B', 1700, { playerName: 'P', currentGameName: 'GameB' })

    expect(playtime).toEqual(first)
  })

  it('test_missing_session_is_noop', async () => {
    const { service, playtime, sessions, queue } = createHarness()

    await service.handle('g1', 's1', null, 1000)

    expect(playtime).toEqual([])
    expect(sessions).toEqual([])
    expect(service.get('g1', 's1')).toBeNull()
    expect(queue.size).toBe(0)
  })
})

describe('SessionService notifications', () => {
  it('enqueues a start item carrying the player, game and raw status', async () => {
    const harness = createHarness()
    const status = { name: 'Alice', avatarfull: 'https://cdn/full.jpg', avatar: 'https://cdn/small.jpg', gameid: '570' }

    await harness.service.handle('g1', 's1', '570', 1000, { playerName: 'Alice', currentGameName: '刀塔 2', status })

    expect(harness.queue.get('g1')).toEqual([
      {
        type: 'start',
        name: 'Alice',
        game: '刀塔 2',
        sid: 's1',
        gameid: '570',
        status,
        startAt: 1000,
      },
    ])
    expect(harness.state.sessionMeta.get(sessionKey('g1', 's1'))).toEqual({
      playerName: 'Alice',
      gameName: '刀塔 2',
      avatarUrl: 'https://cdn/full.jpg',
    })
  })

  it('enqueues an end item with the formatted duration, tip and avatar fallback', async () => {
    const { state, service, queue } = createHarness()
    state.groupLastStates.set('g1', new Map([['s1', { avatarfull: 'https://cdn/full.jpg', avatar: 'https://cdn/small.jpg' }]]))

    await service.handle('g1', 's1', '570', 1000, { playerName: 'Alice', currentGameName: '刀塔 2' })
    await service.handle('g1', 's1', null, 1300)
    await service.tickDue(1480)

    const [item] = queue.get('g1')!.filter((entry) => entry.type === 'end')
    expect(item).toMatchObject({
      type: 'end',
      name: 'Alice',
      game: '刀塔 2',
      sid: 's1',
      gameid: '570',
      quitTime: 1300,
      durationMin: 5,
      avatarUrl: 'https://cdn/full.jpg',
      tipText: 'tip',
    })
    expect(item.durationStr).toBe('5.0分钟')
    // 结束卡的时长不含 180 秒等待
    expect(state.groupLastQuitTimes.get('g1')!.get('s1')!.get('570')).toBe(1480)
    expect(state.sessionMeta.size).toBe(0)
  })

  it('suppresses the start with skipPush, but the end pushed by the tick is not suppressed', async () => {
    const { state, service, playtime, queue } = createHarness()

    await service.handle('g1', 's1', '570', 1000, { playerName: 'P', skipPush: true })
    await service.handle('g1', 's1', null, 1300, { playerName: 'P', skipPush: true })
    expect(queue.size).toBe(0)

    // 与原实现一致：tick_due 以 skip_push=False 结算，结束卡照常入队
    await service.tickDue(1480)

    expect(queue.get('g1')!.map((item) => item.type)).toEqual(['end'])
    expect(playtime).toHaveLength(1)
    expect(state.groupLastQuitTimes.get('g1')!.get('s1')!.get('570')).toBe(1480)
  })

  it('suppresses start and end notifications when the group monitor is off or the notify switches are off', async () => {
    const off = createHarness()
    off.state.groupMonitorEnabled.set('g1', false)
    await off.service.handle('g1', 's1', '570', 1000, { playerName: 'P' })
    await off.service.handle('g1', 's1', null, 1300, { playerName: 'P' })
    await off.service.tickDue(1480)
    expect(off.queue.size).toBe(0)
    expect(off.playtime).toHaveLength(1)

    const muted = createHarness({ settings: { enableGameStartNotify: false, enableGameEndNotify: false } })
    await muted.service.handle('g1', 's1', '570', 1000, { playerName: 'P' })
    await muted.service.handle('g1', 's1', null, 1300, { playerName: 'P' })
    await muted.service.tickDue(1480)
    expect(muted.queue.size).toBe(0)
  })

  it('applies the game blacklist to notifications but not to bookkeeping', async () => {
    const { service, playtime, queue } = createHarness({ settings: { gameFilterMode: '黑名单', gameFilterIds: '570' } })

    await service.handle('g1', 's1', '570', 1000, { playerName: 'P' })
    await service.handle('g1', 's1', null, 1300, { playerName: 'P' })
    await service.tickDue(1480)

    expect(queue.size).toBe(0)
    expect(playtime).toHaveLength(1)
  })

  it('marks state dirty only when something happened', async () => {
    const { state, service } = createHarness()
    await service.handle('g1', 's1', '570', 1000, { playerName: 'P' })
    expect(state.dataDirty).toBe(true)
    state.dataDirty = false

    await service.handle('g1', 's1', '570', 1100, { playerName: 'P' })
    expect(state.dataDirty).toBe(false)

    await service.tickDue(1200)
    expect(state.dataDirty).toBe(false)
  })

  it('remembers the last eight distinct games of a group', async () => {
    const { state, service } = createHarness()
    for (const gameid of ['1', '2', '3', '4', '5', '6', '7', '8', '9']) {
      await service.handle('g1', 's1', gameid, 1000, { playerName: 'P' })
    }
    await service.handle('g1', 's1', '9', 1100, { playerName: 'P' })

    expect(state.groupRecentGames.get('g1')).toEqual(['2', '3', '4', '5', '6', '7', '8', '9'])
  })
})

describe('SessionService fluctuation notices', () => {
  /** 开始 → 退出 → 窗口内回到同一游戏：产生一次 fluctuation 事件。 */
  const runNotices = async (harness: ReturnType<typeof createHarness>, options: { skipPush?: boolean } = {}) => {
    const skipPush = options.skipPush ?? false
    await harness.service.handle('g1', 's1', '570', 1000, { playerName: 'P', currentGameName: '刀塔 2', skipPush })
    await harness.service.handle('g1', 's1', null, 1100, { playerName: 'P', skipPush })
    await harness.service.handle('g1', 's1', '570', 1200, { playerName: 'P', currentGameName: '刀塔 2', skipPush })
    await harness.service.tasks.cancelAll()
    return harness
  }

  it('sends the fluctuation text directly to every notify target when enabled', async () => {
    const other: NotifyTarget = { platform: 'onebot', selfId: 'bot', channelId: '20002', guildId: null }
    const failing: NotifyTarget = { platform: 'onebot', selfId: 'bot', channelId: '30003', guildId: null }
    const sent: { target: NotifyTarget; text: string }[] = []
    const state = new MonitorState()
    const service = new SessionService({
      state,
      settings: () => ({ ...DEFAULT_SETTINGS, enableNetworkFluctuationNotify: true }),
      logger: createCapturingLogger().logger,
      recorder: { recordClosed() {} },
      enqueue: () => {},
      getNotifyTargets: () => [TARGET, other, failing],
      sendText: async (target, text) => {
        if (target === failing) throw new Error('down')
        sent.push({ target, text })
      },
      endGameTip: () => 'tip',
    })

    await service.handle('g1', 's1', '570', 1000, { playerName: 'P', currentGameName: '刀塔 2' })
    await service.handle('g1', 's1', null, 1100, { playerName: 'P' })
    await service.handle('g1', 's1', '570', 1200, { playerName: 'P', currentGameName: '刀塔 2' })
    await service.tasks.cancelAll()

    expect(sent).toEqual([
      { target: TARGET, text: FLUCTUATION_TEXT('P', '刀塔 2') },
      { target: other, text: '📡 网络波动：P 在游玩 刀塔 2 时重启游戏/网络波动了' },
    ])
    expect(state.sessions.get(sessionKey('g1', 's1'))!.state).toBe('playing')
  })

  it('stays silent when the switch is off, for filtered games, without targets, or with skipPush', async () => {
    const enabled = { enableNetworkFluctuationNotify: true }
    const notices = async (options: Parameters<typeof createHarness>[0], extra: { skipPush?: boolean } = {}) =>
      (await runNotices(createHarness(options), extra)).sent

    expect(await notices({ targets: [TARGET] })).toEqual([])
    expect(await notices({ settings: enabled })).toEqual([])
    expect(await notices({ settings: { ...enabled, gameFilterMode: '黑名单', gameFilterIds: '570' }, targets: [TARGET] })).toEqual([])
    expect(await notices({ settings: enabled, targets: [TARGET] }, { skipPush: true })).toEqual([])
    expect(await notices({ settings: enabled, targets: [TARGET] })).toHaveLength(1)
  })

  it('stays silent during quiet hours', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 0, 1, 3, 0))
    try {
      const quiet = createHarness({ settings: { enableNetworkFluctuationNotify: true, notifyQuietHours: '0,8' }, targets: [TARGET] })
      await runNotices(quiet)
      expect(quiet.sent).toEqual([])

      const daytime = createHarness({ settings: { enableNetworkFluctuationNotify: true, notifyQuietHours: '22,6' }, targets: [TARGET] })
      vi.setSystemTime(new Date(2026, 0, 1, 15, 0))
      await runNotices(daytime)
      expect(daytime.sent).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('SessionService with achievement hooks', () => {
  it('starts polling on start and hands the old snapshot to the delayed check on close', async () => {
    const calls: string[] = []
    const achievements: AchievementHooks = {
      ensurePoll: async (...args) => {
        calls.push(`ensure:${args.join(',')}`)
      },
      onSessionClosed: (groupId, sid, gameid) => {
        calls.push(`closed:${groupId},${sid},${gameid}`)
        return ['ach-1']
      },
      delayedFinalCheck: (groupId, sid, gameid, playerName, gameName, snapshot) => {
        calls.push(`delayed:${groupId},${sid},${gameid},${playerName},${gameName},${snapshot?.join('|')}`)
      },
    }
    const { service } = createHarness({ settings: { enableAchievementPoll: true }, achievements })

    await service.handle('g1', 's1', '570', 1000, { playerName: 'P', currentGameName: '刀塔 2' })
    await service.handle('g1', 's1', null, 1300, { playerName: 'P' })
    await service.tickDue(1480)

    expect(calls).toEqual(['ensure:g1,s1,570,P,刀塔 2', 'closed:g1,s1,570', 'delayed:g1,s1,570,P,刀塔 2,ach-1'])
  })

  it('does not start polling for filtered games or silent baselines, but still closes and compensates', async () => {
    const calls: string[] = []
    const achievements: AchievementHooks = {
      ensurePoll: async () => {
        calls.push('ensure')
      },
      onSessionClosed: (groupId, sid, gameid) => {
        calls.push(`closed:${groupId},${sid},${gameid}`)
        return null
      },
      delayedFinalCheck: () => {
        calls.push('delayed')
      },
    }

    const filtered = createHarness({
      settings: { enableAchievementPoll: true, gameFilterMode: '黑名单', gameFilterIds: '570' },
      achievements,
    })
    await filtered.service.handle('g1', 's1', '570', 1000, { playerName: 'P' })
    expect(calls).toEqual([])
    await filtered.service.handle('g1', 's1', null, 1100, { playerName: 'P' })
    await filtered.service.tickDue(1280)
    // 结束时的清理与延迟补偿不看黑白名单（与原实现一致）
    expect(calls).toEqual(['closed:g1,s1,570', 'delayed'])

    calls.length = 0
    const skipped = createHarness({ settings: { enableAchievementPoll: true }, achievements })
    await skipped.service.handle('g1', 's1', '570', 1000, { playerName: 'P', skipPush: true })
    expect(calls).toEqual([])
    await skipped.service.handle('g1', 's1', null, 1100, { playerName: 'P', skipPush: true })
    await skipped.service.tickDue(1280)
    expect(calls).toEqual(['closed:g1,s1,570', 'delayed'])
  })
})

describe('SessionService housekeeping', () => {
  it('discards the sessions of a group or of a player', async () => {
    const { state, service } = createHarness()
    await service.handle('g1', 's1', '570', 1000, { playerName: 'P' })
    await service.handle('g1', 's2', '570', 1000, { playerName: 'Q' })
    await service.handle('g2', 's1', '570', 1000, { playerName: 'P' })

    service.discardGroup('g2')
    expect(service.get('g2', 's1')).toBeNull()
    expect(service.get('g1', 's1')!.state).toBe('playing')

    service.discardPlayer('s1')
    expect(service.get('g1', 's1')).toBeNull()
    expect(state.sessionMeta.has(sessionKey('g1', 's1'))).toBe(false)
    expect(service.get('g1', 's2')!.state).toBe('playing')
  })

  it('serializes concurrent updates of the same player in call order', async () => {
    const { service } = createHarness()

    const first = service.handle('g1', 's1', '570', 1000, { playerName: 'P' })
    const second = service.handle('g1', 's1', null, 1100, { playerName: 'P' })
    const [a, b] = await Promise.all([first, second])

    expect(a.session!.state).toBe('playing')
    expect(b.session!.state).toBe('confirming_exit')
    expect(service.get('g1', 's1')!.state).toBe('confirming_exit')
  })

  it('matches startedAt against the game id as a string', async () => {
    const { service } = createHarness()
    await service.handle('g1', 's1', 570, 1000, { playerName: 'P' })
    expect(service.startedAt('g1', 's1', 570)).toBe(1000)
    expect(service.startedAt('g1', 's1', '0570')).toBeNull()
    expect(service.startedAt('g1', 's1')).toBe(1000)
    expect(service.startedAt('g1', 'nobody')).toBeNull()
  })

  it('passes the tip provider result into end items', async () => {
    const { service, queue } = createHarness()
    await service.handle('g1', 's1', '570', 1000, { playerName: 'P' })
    await service.handle('g1', 's1', null, 1300)
    await service.tickDue(1480)
    expect(queue.get('g1')!.at(-1)!.tipText).toBe('tip')
    expect(endGameTip(2400)).toContain('椅子')
  })
})
