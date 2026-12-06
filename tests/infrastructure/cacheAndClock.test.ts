import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { InFlightRequests } from '../../src/infrastructure/cache/inflight.js'
import { DEFAULT_CACHE_TTLS, TtlCache } from '../../src/infrastructure/cache/ttlCache.js'
import { isAbortError, systemClock, systemScheduler } from '../../src/application/ports/clock.js'

describe('TtlCache (ported from test_price_cache.py)', () => {
  it('hits and expires', () => {
    const now = { value: 100 }
    const cache = new TtlCache({ price: 5 }, () => now.value)
    cache.set('price', 'appid:CN', { current_price: 10 })
    expect(cache.get('price', 'appid:CN')).toEqual({ current_price: 10 })
    now.value = 105
    expect(cache.get('price', 'appid:CN')).toBeNull()
  })

  it('clear removes entries', () => {
    const cache = new TtlCache({ price: 5 })
    cache.set('price', 'key', 'value')
    expect(cache.get('price', 'key')).toBe('value')
    cache.clear()
    expect(cache.get('price', 'key')).toBeNull()
    expect(cache.size).toBe(0)
  })

  it('provides the three documented default TTLs', () => {
    expect(DEFAULT_CACHE_TTLS).toEqual({ itad_summary: 300, region_price: 300, store_detail: 3600 })
    const now = { value: 0 }
    const cache = new TtlCache(null, () => now.value)
    cache.set('itad_summary', 'k', 1)
    cache.set('region_price', 'k', 2)
    cache.set('store_detail', 'k', 3)
    now.value = 299
    expect(cache.get('itad_summary', 'k')).toBe(1)
    now.value = 300
    expect(cache.get('itad_summary', 'k')).toBeNull()
    expect(cache.get('region_price', 'k')).toBeNull()
    expect(cache.get('store_detail', 'k')).toBe(3)
  })

  it('does not store kinds without a positive TTL and keeps kinds apart', () => {
    const cache = new TtlCache({ a: 10 }, () => 0)
    cache.set('unknown', 'k', 'x')
    cache.set('a', 'k', 'y')
    expect(cache.get('unknown', 'k')).toBeNull()
    expect(cache.get('a', 'k')).toBe('y')
    expect(cache.delete('a', 'k')).toBe(true)
    expect(cache.get('a', 'k')).toBeNull()
  })
})

describe('InFlightRequests (ported from test_inflight_requests.py)', () => {
  it('same key reuses one task', async () => {
    const merged = new InFlightRequests()
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    const factory = async () => {
      calls += 1
      await gate
      return 'value'
    }

    const first = merged.getOrCreate('same', factory)
    const second = merged.getOrCreate('same', factory)
    expect(merged.pendingCount).toBe(1)
    release()
    expect(await Promise.all([first, second])).toEqual(['value', 'value'])
    expect(calls).toBe(1)
    expect(merged.pendingCount).toBe(0)
  })

  it('failed task is removed', async () => {
    const merged = new InFlightRequests()
    let calls = 0

    const factory = async () => {
      calls += 1
      throw new Error('failed')
    }

    await expect(merged.getOrCreate('same', factory)).rejects.toThrow('failed')
    await expect(merged.getOrCreate('same', factory)).rejects.toThrow('failed')
    expect(calls).toBe(2)
    expect(merged.pendingCount).toBe(0)
  })

  it('uses separate tasks for different keys', async () => {
    const merged = new InFlightRequests()
    const a = merged.getOrCreate('a', async () => 'A')
    const b = merged.getOrCreate('b', async () => 'B')
    expect(await Promise.all([a, b])).toEqual(['A', 'B'])
  })

  it('does not cancel the shared request when a waiter walks away', async () => {
    const merged = new InFlightRequests()
    let finished = false
    const pending = merged.getOrCreate('k', async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 20))
      finished = true
      return 'done'
    })
    // 第一个等待者不再等待结果
    pending.catch(() => {})
    await new Promise<void>((resolve) => setTimeout(resolve, 60))
    expect(finished).toBe(true)
    expect(await pending).toBe('done')
  })

  it('cancels everything on clear()', async () => {
    const merged = new InFlightRequests()
    const pending = merged.getOrCreate('k', (signal) => systemClock.sleep(10_000, signal))
    await vi.waitFor(() => expect(merged.pendingCount).toBe(1))
    await merged.clear()
    expect(merged.pendingCount).toBe(0)
    const error = await pending.catch((err: unknown) => err)
    expect(isAbortError(error)).toBe(true)
  })
})

describe('systemClock / systemScheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('sleep resolves once the delay has passed', async () => {
    let done = false
    const sleeping = systemClock.sleep(1000).then(() => {
      done = true
    })
    await vi.advanceTimersByTimeAsync(999)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await sleeping
    expect(done).toBe(true)
  })

  it('sleep rejects with an AbortError when the signal fires', async () => {
    const controller = new AbortController()
    const sleeping = systemClock.sleep(10_000, controller.signal)
    controller.abort()
    await expect(sleeping).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('sleep rejects immediately if the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(systemClock.sleep(0, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('scheduler timers run and can be cancelled', async () => {
    let ticks = 0
    const stopInterval = systemScheduler.setInterval(() => {
      ticks += 1
    }, 100)
    let fired = false
    const cancelTimeout = systemScheduler.setTimeout(() => {
      fired = true
    }, 500)
    await vi.advanceTimersByTimeAsync(350)
    expect(ticks).toBe(3)
    stopInterval()
    cancelTimeout()
    await vi.advanceTimersByTimeAsync(1000)
    expect(ticks).toBe(3)
    expect(fired).toBe(false)
  })

  it('reports whole seconds', () => {
    vi.setSystemTime(new Date('2026-12-05T12:00:00.750Z'))
    expect(systemClock.nowSeconds()).toBe(Math.floor(Date.now() / 1000))
    expect(systemClock.nowDate().toISOString()).toBe('2026-12-05T12:00:00.750Z')
  })
})
