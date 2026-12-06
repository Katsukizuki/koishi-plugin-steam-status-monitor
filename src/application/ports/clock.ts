/**
 * 时钟与定时器端口。
 *
 * 业务代码不直接调用 Date / setTimeout，而是经由注入的 Clock 与 Scheduler，
 * 这样测试可以推进虚拟时间，宿主层也可以把定时器绑定到插件 fiber 的生命周期上。
 */

export interface Clock {
  /** 当前 Unix 时间（秒，向下取整），对应原插件的 int(time.time())。 */
  nowSeconds(): number
  /** 当前 Unix 时间（毫秒）。 */
  nowMs(): number
  /** 单调时钟（毫秒），供 TTL 缓存使用，对应原插件的 time.monotonic()。 */
  monotonicMs(): number
  /** 当前本地时间。静默时段、04:00 日界、推送时刻都以它为准。 */
  nowDate(): Date
  /** 休眠指定毫秒；signal 中止时以 AbortError 拒绝。 */
  sleep(ms: number, signal?: AbortSignal): Promise<void>
}

export interface Scheduler {
  /** 延迟执行一次，返回取消函数。 */
  setTimeout(callback: () => void, delayMs: number): () => void
  /** 周期执行，返回取消函数。 */
  setInterval(callback: () => void, delayMs: number): () => void
}

export function createAbortError(reason?: unknown): Error {
  const error = new Error('操作已取消', { cause: reason })
  error.name = 'AbortError'
  return error
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

export const systemClock: Clock = {
  nowSeconds: () => Math.floor(Date.now() / 1000),
  nowMs: () => Date.now(),
  monotonicMs: () => performance.now(),
  nowDate: () => new Date(),
  sleep: (ms, signal) => {
    if (signal?.aborted) return Promise.reject(createAbortError(signal.reason))
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer)
        reject(createAbortError(signal?.reason))
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  },
}

export const systemScheduler: Scheduler = {
  setTimeout: (callback, delayMs) => {
    const timer = setTimeout(callback, delayMs)
    return () => clearTimeout(timer)
  },
  setInterval: (callback, delayMs) => {
    const timer = setInterval(callback, delayMs)
    return () => clearInterval(timer)
  },
}
