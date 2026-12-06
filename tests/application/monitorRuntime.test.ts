import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG } from '../../src/config.js'
import { MonitorRuntime } from '../../src/application/runtime/monitorRuntime.js'
import { InMemoryMonitorStore } from '../../src/application/ports/store.js'
import { createAbortError, type Clock, type Scheduler } from '../../src/application/ports/clock.js'
import { createCapturingLogger, createFakeClock } from '../helpers/harness.js'

function createRuntime(initial?: ConstructorParameters<typeof InMemoryMonitorStore>[0]) {
  const store = new InMemoryMonitorStore(initial)
  const { clock: baseClock } = createFakeClock()
  let now = 1_760_000_000
  const clock: Clock = {
    ...baseClock,
    nowSeconds: () => now,
    nowMs: () => now * 1000,
    nowDate: () => new Date(now * 1000),
    sleep: (ms, signal) => new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(createAbortError(signal.reason))
      const onAbort = (): void => { clearTimeout(timer); reject(createAbortError(signal?.reason)) }
      const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); now += Math.floor(ms / 1000); resolve() }, 0)
      signal?.addEventListener('abort', onAbort, { once: true })
    }),
  }
  const timers: { cancel: ReturnType<typeof vi.fn>; callback: () => void; delay: number }[] = []
  const scheduler: Scheduler = {
    setTimeout: (callback, delay) => {
      const cancel = vi.fn()
      timers.push({ callback: callback as () => void, delay, cancel })
      return cancel
    },
    setInterval: () => () => {},
  }
  const { logger } = createCapturingLogger()
  const initialize = vi.fn()
  const onMinute = vi.fn()
  const achievements = {
    cancelTasks: vi.fn(() => 0), forget: vi.fn(), cancelAll: vi.fn(async () => {}),
    ensurePoll: vi.fn(async () => {}), onSessionClosed: vi.fn(() => null), delayedFinalCheck: vi.fn(),
  }
  const stopOwnedGames = vi.fn(async () => {})
  const steam = {
    fetchPlayerStatusesBatch: vi.fn(async () => new Map()),
    getChineseGameName: vi.fn(async (_id: unknown, fallback?: string | null) => fallback ?? '游戏'),
  }
  const runtime = new MonitorRuntime({
    config: { ...DEFAULT_CONFIG, steamApiKey: 'key' },
    clock,
    scheduler,
    logger,
    store,
    messenger: { send: vi.fn(async () => {}) },
    steam,
    renderImage: vi.fn(async () => null),
    achievements,
    initialize,
    onMinute,
    stopOwnedGames,
  })
  return { runtime, store, timers, initialize, onMinute, achievements, stopOwnedGames, steam }
}

const target = { platform: 'test', selfId: 'bot', channelId: '123', guildId: null }

describe('MonitorRuntime composition', () => {
  it('hydrates state, resumes eligible groups, and starts once', async () => {
    const { runtime, timers, initialize } = createRuntime({
      groups: new Map([['123', ['s1']], ['456', ['s2']]]),
      monitorEnabled: new Map([['123', true], ['456', false]]),
      notifyTargets: new Map([['123', target], ['456', { ...target, channelId: '456' }]]),
    })
    await runtime.start()
    await runtime.start()
    expect(initialize).toHaveBeenCalledTimes(1)
    expect([...runtime.state.runningGroups]).toEqual(['123'])
    expect(timers).toHaveLength(1)
    expect(timers[0]!.delay).toBeGreaterThan(0)
    expect(timers[0]!.delay).toBeLessThanOrEqual(60_000)
    await runtime.stop()
    expect(timers.every((timer) => timer.cancel.mock.calls.length === 1)).toBe(true)
  })

  it('does not resume groups without an API key or delivery target', async () => {
    const { runtime } = createRuntime({ groups: new Map([['123', ['s1']]]) })
    await runtime.start()
    expect(runtime.state.runningGroups.size).toBe(0)
    await runtime.stop()
  })

  it('merges persisted settings overlay into live monitor settings', async () => {
    const { runtime } = createRuntime({ settings: new Map<string, unknown>([['enableGameStartNotify', false], ['notifyQuietHours', '23,8']]) })
    await runtime.start()
    expect(runtime.state.settingsOverlay.get('enableGameStartNotify')).toBe(false)
    expect(runtime.state.settingsOverlay.get('notifyQuietHours')).toBe('23,8')
    await runtime.stop()
  })

  it('stops background modules and flushes storage exactly once', async () => {
    const { runtime, store, achievements, stopOwnedGames } = createRuntime()
    const save = vi.spyOn(store, 'saveSessions')
    await runtime.start()
    await runtime.stop()
    await runtime.stop()
    expect(achievements.cancelAll).toHaveBeenCalledTimes(1)
    expect(stopOwnedGames).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledTimes(1)
    expect(runtime.engine.isRunning).toBe(false)
  })
})
