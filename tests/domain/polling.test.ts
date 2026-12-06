import { describe, expect, it } from 'vitest'
import { DEFAULT_POLL_INTERVALS, calculatePollSchedule } from '../../src/domain/monitoring/polling.js'

const schedule = (overrides: Partial<Parameters<typeof calculatePollSchedule>[0]>) =>
  calculatePollSchedule({
    now: 0,
    gameid: null,
    personastate: 0,
    lastlogoff: null,
    fixedInterval: 0,
    ...overrides,
  })

describe('calculatePollSchedule (ported from test_polling.py)', () => {
  it('game uses fastest interval', () => {
    expect(
      schedule({
        now: 1000,
        gameid: '730',
        personastate: 1,
        lastlogoff: null,
        fixedInterval: 0,
        intervals: [1, 3, 5, 10, 20, 30],
      }),
    ).toEqual({ intervalSeconds: 60, label: '1分钟轮询' })
  })

  it('recently offline uses online interval', () => {
    expect(
      schedule({
        now: 2000,
        gameid: null,
        personastate: 0,
        lastlogoff: 1400,
        fixedInterval: 0,
        intervals: [1, 3, 5, 10, 20, 30],
      }),
    ).toEqual({ intervalSeconds: 180, label: '3分钟轮询' })
  })

  it('fixed interval wins', () => {
    expect(schedule({ now: 0, gameid: '730', personastate: 1, lastlogoff: null, fixedInterval: 90 })).toEqual({
      intervalSeconds: 90,
      label: '固定1分钟轮询',
    })
  })
})

describe('calculatePollSchedule (levels and labels)', () => {
  const offlineAt = (minutesAgo: number) => schedule({ now: 1_000_000, lastlogoff: 1_000_000 - minutesAgo * 60 })

  it('picks the documented tier at each boundary (boundaries are inclusive)', () => {
    expect(offlineAt(0).intervalSeconds).toBe(180)
    expect(offlineAt(12).intervalSeconds).toBe(180)
    expect(offlineAt(12.5).intervalSeconds).toBe(300)
    expect(offlineAt(180).intervalSeconds).toBe(300)
    expect(offlineAt(180.5).intervalSeconds).toBe(600)
    expect(offlineAt(1440).intervalSeconds).toBe(600)
    expect(offlineAt(1440.5).intervalSeconds).toBe(1200)
    expect(offlineAt(2880).intervalSeconds).toBe(1200)
    expect(offlineAt(2880.5).intervalSeconds).toBe(1800)
    expect(offlineAt(10000)).toEqual({ intervalSeconds: 1800, label: '30分钟轮询' })
  })

  it('falls back to the slowest tier without lastlogoff', () => {
    for (const lastlogoff of [null, undefined, 0, '']) {
      expect(schedule({ lastlogoff })).toEqual({ intervalSeconds: 1800, label: '30分钟轮询' })
    }
  })

  it('treats every non-zero persona state as online, regardless of lastlogoff', () => {
    // lastlogoff 距今 16665 分钟：单看它属于最慢一档，在线状态必须优先生效。
    for (const personastate of [1, 2, 3, 4, '1', '4']) {
      expect(schedule({ now: 1_000_000, personastate, lastlogoff: 1000 }).intervalSeconds).toBe(180)
    }
    expect(schedule({ now: 1_000_000, personastate: 0, lastlogoff: 1000 }).intervalSeconds).toBe(1800)
  })

  it('accepts lastlogoff given as a numeric string', () => {
    expect(schedule({ now: 2000, lastlogoff: '1400' }).intervalSeconds).toBe(180)
  })

  it('labels fixed intervals in minutes or seconds', () => {
    expect(schedule({ fixedInterval: 600 }).label).toBe('固定10分钟轮询')
    expect(schedule({ fixedInterval: 45 }).label).toBe('固定45秒轮询')
    expect(schedule({ fixedInterval: 600 }).intervalSeconds).toBe(600)
  })

  it('falls back to the default tiers when the configured list is not six long', () => {
    expect(DEFAULT_POLL_INTERVALS).toEqual([1, 3, 5, 10, 20, 30])
    expect(schedule({ gameid: '730', intervals: [2, 4] }).intervalSeconds).toBe(60)
    expect(schedule({ gameid: '730', intervals: [] }).intervalSeconds).toBe(60)
    expect(schedule({ gameid: '730', intervals: null }).intervalSeconds).toBe(60)
  })

  it('uses custom tiers when exactly six are configured', () => {
    expect(schedule({ gameid: '730', intervals: [2, 4, 6, 8, 10, 12] })).toEqual({
      intervalSeconds: 120,
      label: '2分钟轮询',
    })
    expect(schedule({ lastlogoff: 1_000_000 - 200 * 60, now: 1_000_000, intervals: [2, 4, 6, 8, 10, 12] })).toEqual({
      intervalSeconds: 480,
      label: '8分钟轮询',
    })
  })
})
