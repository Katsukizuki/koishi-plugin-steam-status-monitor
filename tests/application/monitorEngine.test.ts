import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MonitorEngine, resumeRunningGroups } from '../../src/application/monitoring/monitorEngine.js'
import { StatusChangeTracker } from '../../src/application/monitoring/statusChangeTracker.js'
import type { MockInstance } from 'vitest'
import { systemClock, systemScheduler } from '../../src/application/ports/clock.js'
import { createAdminHarness, groupTarget, type AdminHarness } from '../helpers/monitorHarness.js'
import { createCapturingLogger } from '../helpers/harness.js'
import type { PlayerSnapshot } from '../../src/domain/types.js'

const BASE = new Date(2026, 0, 1, 12, 0, 20)
const SECOND = 1000
const MINUTE = 60 * SECOND

/** 让夹具的时钟跟着 vitest 的假定时器走。 */
function useSystemTime(harness: AdminHarness): void {
  harness.clock.nowSeconds = () => Math.floor(Date.now() / 1000)
  harness.clock.nowMs = () => Date.now()
  harness.clock.monotonicMs = () => Date.now()
  harness.clock.nowDate = () => new Date()
  harness.clock.sleep = systemClock.sleep
}

interface EngineHarness extends AdminHarness {
  engine: MonitorEngine
  steamCalls: (readonly string[] | undefined)[]
  lines: string[]
  tickDue: MockInstance<(...args: any[]) => any>
  flush: MockInstance<(...args: any[]) => any>
  settle: MockInstance<(...args: any[]) => any>
  checkSpy: MockInstance<(...args: any[]) => any>
  flushIfDue: MockInstance<(...args: any[]) => any>
  flushNow: MockInstance<(...args: any[]) => any>
}

function createEngineHarness(
  options: {
    groups?: Record<string, string[]>
    running?: string[]
    disabled?: string[]
    fetch?: (ids: readonly string[], signal?: AbortSignal) => Promise<Map<string, PlayerSnapshot>>
    detailed?: boolean
    onMinute?: () => Promise<void> | void
  } = {},
): EngineHarness {
  const harness = createAdminHarness({ groups: options.groups ?? { g1: ['s1'] } })
  useSystemTime(harness)
  harness.state.notifyTargets.clear()
  for (const groupId of options.running ?? ['g1']) harness.state.runningGroups.add(groupId)
  for (const groupId of options.disabled ?? []) harness.state.groupMonitorEnabled.set(groupId, false)
  const { logger, lines } = createCapturingLogger()
  const steamCalls: (readonly string[] | undefined)[] = []
  const engine = new MonitorEngine({
    state: harness.state,
    clock: harness.clock,
    scheduler: systemScheduler,
    logger,
    settings: () => harness.settings,
    detailedPollLog: () => options.detailed ?? true,
    steam: {
      fetchPlayerStatusesBatch: async (ids, _retry, signal) => {
        steamCalls.push(ids)
        return options.fetch ? options.fetch(ids, signal) : new Map()
      },
    },
    tracker: harness.tracker,
    sessions: harness.sessions,
    pipeline: harness.pipeline,
    presence: harness.presence,
    persistence: harness.persistence,
    hooks: { onMinute: options.onMinute },
  })
  return {
    ...harness,
    engine,
    steamCalls,
    lines,
    tickDue: vi.spyOn(harness.sessions, 'tickDue'),
    flush: vi.spyOn(harness.pipeline, 'flushPendingEndNotifications'),
    settle: vi.spyOn(harness.presence, 'settlePendingOffline'),
    checkSpy: vi.spyOn(harness.tracker, 'checkStatusChange'),
    flushIfDue: vi.spyOn(harness.persistence, 'flushIfDue'),
    flushNow: vi.spyOn(harness.persistence, 'flushNow'),
  }
}

/** 跑完初始化轮询（启动后 10 秒），返回当时的调用计数基线。 */
async function finishInit(harness: EngineHarness) {
  harness.engine.start()
  await vi.advanceTimersByTimeAsync(10 * SECOND)
  return {
    steam: harness.steamCalls.length,
    checkSpy: harness.checkSpy.mock.calls.length,
    flush: harness.flush.mock.calls.length,
    tick: harness.tickDue.mock.calls.length,
  }
}

describe('MonitorEngine (ported from test_polling_loop.py)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(BASE)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('test_fetch_keeps_ticking_while_steam_request_blocks', async () => {
    let blocking = false
    let release: (status: Map<string, PlayerSnapshot>) => void = () => {}
    const harness = createEngineHarness({
      groups: { g1: ['s1'] },
      fetch: (ids) =>
        blocking
          ? new Promise((resolve) => {
              release = resolve
            })
          : Promise.resolve(new Map(ids.map((sid) => [sid, { personastate: 0, name: sid }]))),
    })
    const baseline = await finishInit(harness)
    // 初始化已把该玩家排到 30 分钟后；强制到点，触发 12:01:00 的主循环轮询
    harness.state.ensureNextPoll('g1').set('s1', 0)
    blocking = true

    await vi.advanceTimersByTimeAsync(40 * SECOND + 2500)

    // Steam 请求卡住期间：结算到期会话的 tick 至少跑了一次，通知 flush 在查询前后都有
    expect(harness.steamCalls).toHaveLength(baseline.steam + 1)
    expect(harness.tickDue.mock.calls.length).toBeGreaterThan(baseline.tick)
    expect(harness.flush.mock.calls.length).toBeGreaterThan(baseline.flush + 1)

    release(new Map([['s1', { personastate: 1, name: 'P' }]]))
    await vi.advanceTimersByTimeAsync(45 * SECOND)

    // 请求返回后本轮正常收尾
    expect(harness.checkSpy).toHaveBeenCalledWith('g1', { singleSid: 's1', statusOverride: { personastate: 1, name: 'P' } })
    expect(harness.settle).toHaveBeenCalledTimes(1)
  })

  it('builds a silent baseline for every enabled group ten seconds after start', async () => {
    const harness = createEngineHarness({
      groups: { g1: ['s1', 's2'], g2: ['s1'] },
      disabled: ['g2'],
      fetch: async (ids) =>
        new Map(
          ids.map((sid) => [
            sid,
            sid === 's1' ? { gameid: '730', name: 'P', personastate: 1 } : { personastate: 0, name: 'Q' },
          ]),
        ),
    })
    harness.state.startupStaleGroups.set('g1', true)
    harness.state.notifyTargets.set('g1', groupTarget('g1'))

    harness.engine.start()
    await vi.advanceTimersByTimeAsync(10 * SECOND - 1)
    expect(harness.steamCalls).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1)

    // Steam 查询按 SteamID 去重，且只包含监控未关闭的群
    expect(harness.steamCalls).toEqual([['s1', 's2']])
    // 状态基线按群保存：g1 的两个玩家逐个初始化；监控关闭的 g2 不初始化
    expect(harness.checkSpy.mock.calls.map((call) => [call[0], call[1].singleSid, call[1].skipPush])).toEqual([
      ['g1', 's1', true],
      ['g1', 's2', true],
    ])
    expect([...harness.state.ensureLastStates('g1').keys()]).toEqual(['s1', 's2'])
    expect(harness.state.groupLastStates.has('g2')).toBe(false)
    // s1 正在游戏：建立会话，但不推送（启动基线）
    expect(harness.sessions.get('g1', 's1')!.state).toBe('playing')
    expect(harness.queuedGroups()).toEqual([])
    // 初始化期间该群被标记为“停机期间遗留”，初始化结束后清除
    expect(harness.state.startupStaleGroups.size).toBe(0)
    expect(harness.lines).toEqual([
      'info | ====== Steam状态监控初始化日志 ======\n群g1：\n🟢【P】正在玩 未知游戏（1分钟轮询）\n⚪️【Q】离线（30分钟轮询）\n' + '='.repeat(53),
    ])
  })

  it('polls only the players that are due, once per minute boundary', async () => {
    const minutes: string[] = []
    const harness = createEngineHarness({
      groups: { g1: ['s1'], g2: ['s2'], g3: ['s3'] },
      running: ['g1', 'g2', 'g3'],
      disabled: ['g3'],
      onMinute: () => void minutes.push(new Date().toISOString().slice(14, 19)),
    })
    const baseline = await finishInit(harness)
    harness.state.ensureNextPoll('g2').set('s2', Date.now() / 1000 + 3600)

    // 12:00:30 → 12:01:00：整分钟触发第一轮
    await vi.advanceTimersByTimeAsync(30 * SECOND)
    expect(harness.steamCalls).toHaveLength(baseline.steam + 1)
    expect(harness.steamCalls.at(-1)).toEqual(['s1'])
    expect(harness.checkSpy.mock.calls.slice(baseline.checkSpy).map((call) => call[0])).toEqual(['g1'])
    expect(minutes).toEqual(['01:00'])
    expect(harness.settle).toHaveBeenCalledTimes(1)
    // 查询前结算一次并 flush，查询后再结算下线待定并 flush
    expect(harness.flush.mock.calls.length).toBe(baseline.flush + 2)
    expect(harness.tickDue.mock.calls.length).toBeGreaterThan(baseline.tick)

    // 一轮结束后的 40 秒缓冲里不再触发；到下一个整分钟才有下一轮
    await vi.advanceTimersByTimeAsync(50 * SECOND)
    expect(harness.steamCalls).toHaveLength(baseline.steam + 1)
    // 上一轮 12:01:40 收尾后才安排下一轮；到 12:02:00 再跑一轮
    await vi.advanceTimersByTimeAsync(40 * SECOND)
    expect(harness.steamCalls).toHaveLength(baseline.steam + 2)
    expect(minutes).toEqual(['01:00', '02:00'])
  })

  it('skips the Steam request and the second flush when nothing is due', async () => {
    const harness = createEngineHarness({ groups: { g1: ['s1'] } })
    const baseline = await finishInit(harness)
    harness.state.ensureNextPoll('g1').set('s1', Date.now() / 1000 + 3600)
    harness.state.pendingNotifications.set('g1', [])
    harness.pipeline.enqueue('g1', [{ type: 'online', sid: 's1', name: 'P', eventTime: 1 }])

    await vi.advanceTimersByTimeAsync(40 * SECOND)

    expect(harness.steamCalls).toHaveLength(baseline.steam)
    expect(harness.flush.mock.calls.length).toBe(baseline.flush + 1)
    expect(harness.tickDue).toHaveBeenCalledTimes(baseline.tick + 1)
    // 没有快照就不结算下线待定
    expect(harness.settle).not.toHaveBeenCalled()
    expect(harness.queuedGroups()).toEqual([])
  })

  it('writes throttled state when it is dirty and due', async () => {
    const harness = createEngineHarness({ groups: { g1: ['s1'] } })
    await finishInit(harness)
    const save = vi.spyOn(harness.persistence, 'savePersistentData')
    harness.state.dataDirty = true
    harness.state.lastSaveTime = Date.now() / 1000 - 301

    await vi.advanceTimersByTimeAsync(40 * SECOND)

    expect(harness.flushIfDue).toHaveBeenCalled()
    expect(save).toHaveBeenCalledWith(true)
  })

  it('logs a failing player, keeps the other groups going and keeps polling', async () => {
    const harness = createEngineHarness({ groups: { g1: ['s1'], g2: ['s2'] }, running: ['g1', 'g2'] })
    const baseline = await finishInit(harness)
    harness.checkSpy.mockImplementation(async (groupId: string, options) => {
      if (groupId === 'g1') throw new Error('boom')
      return StatusChangeTracker.prototype.checkStatusChange.call(harness.tracker, groupId, options)
    })

    await vi.advanceTimersByTimeAsync(40 * SECOND)

    expect(harness.checkSpy.mock.calls.slice(baseline.checkSpy).map((call) => call[0]).sort()).toEqual(['g1', 'g2'])
    expect(harness.lines.some((line) => line.includes('[轮询] check_status_change 异常: Error: boom (gid=g1)'))).toBe(true)
    expect(harness.settle).toHaveBeenCalledTimes(1)
  })

  it('survives an exception inside a round and resumes five seconds later', async () => {
    let attempts = 0
    const harness = createEngineHarness({
      onMinute: () => {
        attempts += 1
        if (attempts === 1) throw new Error('rank push exploded')
      },
    })
    const baseline = await finishInit(harness)

    await vi.advanceTimersByTimeAsync(40 * SECOND)

    expect(attempts).toBe(1)
    expect(harness.lines.some((line) => line.includes('主轮询循环异常，5 秒后继续: Error: rank push exploded'))).toBe(true)
    expect(harness.steamCalls).toHaveLength(baseline.steam)

    // 异常没有让循环失效：下一个整分钟照常开始新一轮
    await vi.advanceTimersByTimeAsync(60 * SECOND)
    expect(attempts).toBe(2)
    expect(harness.steamCalls).toHaveLength(baseline.steam + 1)
  })

  it('test_cancel_and_await_stops_background_loop: stop() halts every timer and flushes once', async () => {
    const harness = createEngineHarness({ groups: { g1: ['s1'] } })
    await finishInit(harness)
    const baseline = harness.steamCalls.length
    const flushed = harness.flush.mock.calls.length

    await harness.engine.stop()
    expect(harness.engine.isRunning).toBe(false)
    expect(harness.flushNow).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(10 * MINUTE)

    expect(harness.steamCalls).toHaveLength(baseline)
    expect(harness.flush.mock.calls.length).toBe(flushed)
    expect(harness.flushNow).toHaveBeenCalledTimes(1)
    // 重复停止是空操作
    await harness.engine.stop()
    expect(harness.flushNow).toHaveBeenCalledTimes(1)
  })

  it('stop() abandons a round that is blocked on Steam and logs the cancellation', async () => {
    let blocking = false
    const harness = createEngineHarness({
      fetch: (ids) =>
        blocking
          ? new Promise(() => {})
          : Promise.resolve(new Map(ids.map((sid) => [sid, { personastate: 0, name: sid }]))),
    })
    await finishInit(harness)
    harness.state.ensureNextPoll('g1').set('s1', 0)
    blocking = true
    await vi.advanceTimersByTimeAsync(40 * SECOND)
    expect(harness.steamCalls).toHaveLength(2)

    await harness.engine.stop()

    expect(harness.engine.isRunning).toBe(false)
    expect(harness.lines.some((line) => line.includes('主轮询循环已取消'))).toBe(true)
    expect(harness.flushNow).toHaveBeenCalledTimes(1)
  })

  it('start() is idempotent and can be restarted after a stop', async () => {
    const harness = createEngineHarness({ groups: { g1: ['s1'] } })
    harness.engine.start()
    harness.engine.start()
    await vi.advanceTimersByTimeAsync(10 * SECOND)
    expect(harness.steamCalls).toHaveLength(1)

    await harness.engine.stop()
    harness.engine.start()
    await vi.advanceTimersByTimeAsync(10 * SECOND)
    expect(harness.steamCalls).toHaveLength(2)
    await harness.engine.stop()
  })

  it('prints per-group lines only in detailed mode', async () => {
    const statuses = new Map<string, PlayerSnapshot>([['s1', { gameid: '730', name: 'P', personastate: 1 }]])
    const detailed = createEngineHarness({ fetch: async (ids) => new Map(ids.map((sid) => [sid, statuses.get(sid)!])) })
    await finishInit(detailed)
    detailed.state.ensureNextPoll('g1').set('s1', 0)
    // 12:01:00 开始一轮，40 秒收尾并输出日志；从初始化结束（12:00:30）算起共 70 秒
    await vi.advanceTimersByTimeAsync(70 * SECOND)
    expect(detailed.lines.some((line) => line.includes('====== Steam状态监控轮询日志 ======'))).toBe(true)
    expect(detailed.lines.some((line) => line.includes('群g1：\n🟢【P】正在玩 未知游戏（1分钟轮询）'))).toBe(true)
    await detailed.engine.stop()

    const brief = createEngineHarness({
      detailed: false,
      fetch: async (ids) => new Map(ids.map((sid) => [sid, statuses.get(sid)!])),
    })
    await finishInit(brief)
    brief.state.ensureNextPoll('g1').set('s1', 0)
    await vi.advanceTimersByTimeAsync(70 * SECOND)
    expect(brief.lines.filter((line) => line.includes('周期轮询成功'))).toEqual(['info | 周期轮询成功'])
    await brief.engine.stop()
  })
})

describe('resumeRunningGroups', () => {
  const harness = () => createAdminHarness({ groups: { 111: ['s1'], 222: ['s2'], 333: ['s3'] } })

  it('resumes the groups that have a delivery target, a watchlist and monitoring enabled', () => {
    const h = harness()
    h.state.notifyTargets.set('111', groupTarget('111'))
    h.state.notifyTargets.set('222', groupTarget('222'))
    h.state.groupMonitorEnabled.set('222', false)
    h.state.notifyTargets.set('999', groupTarget('999'))

    expect(resumeRunningGroups(h.state, true)).toEqual(['111'])
    expect([...h.state.runningGroups]).toEqual(['111'])
  })

  it('resumes nothing without an API key, without watchlists or without delivery targets', () => {
    expect(resumeRunningGroups(harness().state, false)).toEqual([])

    const noTargets = harness()
    expect(resumeRunningGroups(noTargets.state, true)).toEqual([])

    const noGroups = createAdminHarness()
    noGroups.state.notifyTargets.set('111', groupTarget('111'))
    expect(resumeRunningGroups(noGroups.state, true)).toEqual([])
  })
})
