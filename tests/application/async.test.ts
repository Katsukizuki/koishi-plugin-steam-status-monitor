import { describe, expect, it, vi } from 'vitest'
import { BackgroundTasks, KeyedMutex } from '../../src/application/support/async.js'
import { createAbortError } from '../../src/application/ports/clock.js'

const defer = <T = void>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

describe('KeyedMutex', () => {
  it('runs critical sections for the same key one after another, in call order', async () => {
    const mutex = new KeyedMutex()
    const order: string[] = []
    const first = defer()
    const p1 = mutex.run('k', async () => {
      order.push('1-start')
      await first.promise
      order.push('1-end')
      return 'a'
    })
    const p2 = mutex.run('k', async () => {
      order.push('2')
      return 'b'
    })
    await flush()
    expect(order).toEqual(['1-start'])
    expect(mutex.isBusy('k')).toBe(true)

    first.resolve()
    expect(await Promise.all([p1, p2])).toEqual(['a', 'b'])
    expect(order).toEqual(['1-start', '1-end', '2'])
    expect(mutex.isBusy('k')).toBe(false)
  })

  it('does not block a different key', async () => {
    const mutex = new KeyedMutex()
    const gate = defer()
    const order: string[] = []
    void mutex.run('a', async () => {
      await gate.promise
      order.push('a')
    })
    await mutex.run('b', async () => {
      order.push('b')
    })
    expect(order).toEqual(['b'])
    gate.resolve()
    await flush()
    expect(order).toEqual(['b', 'a'])
  })

  it('passes the result and the error through, and keeps serving after a failure', async () => {
    const mutex = new KeyedMutex()
    await expect(
      mutex.run('k', async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')

    // 失败不能卡住后面排队的事
    expect(await mutex.run('k', async () => 42)).toBe(42)
    await flush()
    expect(mutex.isBusy('k')).toBe(false)

    const gate = defer()
    const failing = mutex.run('k', async () => {
      await gate.promise
      throw new Error('later')
    })
    const queued = mutex.run('k', async () => 'still runs')
    gate.resolve()
    await expect(failing).rejects.toThrow('later')
    expect(await queued).toBe('still runs')
    // 排队记录在结果交付后的下一轮微任务里清理
    await flush()
    expect(mutex.isBusy('k')).toBe(false)
  })
})

describe('BackgroundTasks', () => {
  it('tracks running tasks until they settle', async () => {
    const tasks = new BackgroundTasks()
    const gate = defer()
    const running = tasks.spawn(async () => {
      await gate.promise
    })
    expect(tasks.size).toBe(1)

    gate.resolve()
    await running
    expect(tasks.size).toBe(0)
  })

  it('reports unhandled errors through onError and swallows the rejection', async () => {
    const onError = vi.fn()
    const tasks = new BackgroundTasks({ onError })
    await tasks.spawn(async () => {
      throw new Error('boom')
    }, 'poll')
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }), 'poll')
    expect(tasks.size).toBe(0)
  })

  it('cancelAll aborts every task and waits for them to finish', async () => {
    const seen: string[] = []
    const tasks = new BackgroundTasks()
    tasks.spawn(async (signal) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => {
          seen.push('first aborted')
          resolve()
        })
      })
    })
    tasks.spawn(async (signal) => {
      expect(signal.aborted).toBe(false)
      seen.push('second started')
    })

    await tasks.cancelAll()

    expect(seen).toEqual(['second started', 'first aborted'])
    expect(tasks.signal.aborted).toBe(true)
    expect(tasks.size).toBe(0)
  })

  it('ignores tasks spawned after cancellation and stays quiet about abort errors', async () => {
    const onError = vi.fn()
    const tasks = new BackgroundTasks({ onError })
    await tasks.cancelAll()

    const gate = defer()
    await tasks.spawn(async () => {
      await gate.promise
      throw new Error('never runs')
    })
    gate.resolve()
    expect(tasks.size).toBe(0)

    // 中止导致的失败不是错误
    const aborting = new BackgroundTasks({ onError })
    await aborting.spawn(async () => {
      throw createAbortError()
    })
    expect(onError).not.toHaveBeenCalled()
  })
})
