/**
 * 协程编排的小工具：按 key 串行化的互斥、可整体取消的后台任务。
 *
 * 对应原插件里的 `asyncio.Lock`（SessionService 每个会话一把）与 `asyncio.create_task`。
 * JS 没有“取消一个 promise”的能力，所以后台任务统一接收 AbortSignal，由持有者在卸载时中止。
 */
import { isAbortError } from '../ports/clock.js'

/** 同一个 key 上的临界区串行执行；不同 key 互不阻塞。先到先得，结果与错误原样返回。 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>()

  run<T>(key: string, critical: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const result = previous.then(() => critical())
    // 尾巴只表示“是否结束”，不传播结果：一次失败不能让后面排队的事全部失败
    const tail = result.then(
      () => undefined,
      () => undefined,
    )
    this.tails.set(key, tail)
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    })
    return result
  }

  /** 是否还有排队或执行中的临界区（测试与诊断用）。 */
  isBusy(key: string): boolean {
    return this.tails.has(key)
  }
}

export interface BackgroundTasksOptions {
  /** 后台任务抛出的未处理错误（被中止的除外）。key 是 spawn 时给出的标签。 */
  onError?: (error: unknown, key?: string) => void
}

/**
 * 后台任务的登记处。`spawn` 登记一个接收 AbortSignal 的异步函数；
 * `cancelAll` 中止全部任务并等它们收尾，用于插件卸载。
 */
export class BackgroundTasks {
  private readonly controller = new AbortController()
  private readonly pending = new Set<Promise<void>>()

  constructor(private readonly options: BackgroundTasksOptions = {}) {}

  get signal(): AbortSignal {
    return this.controller.signal
  }

  spawn(task: (signal: AbortSignal) => Promise<unknown>, key?: string): Promise<unknown> {
    if (this.controller.signal.aborted) return Promise.resolve(undefined)
    const wrapped: Promise<void> = (async () => {
      try {
        await task(this.controller.signal)
      } catch (error) {
        // 因卸载而中止（或任务自己抛出的中止错误）不算故障
        if (this.controller.signal.aborted || isAbortError(error)) return
        this.options.onError?.(error, key)
      }
    })()
    this.pending.add(wrapped)
    void wrapped.then(() => this.pending.delete(wrapped))
    return wrapped
  }

  get size(): number {
    return this.pending.size
  }

  /** 等当前登记的任务全部自然结束（不再接受新任务时使用）。 */
  async whenIdle(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending])
  }

  /** 中止全部任务并等待它们退出。已经结束的任务不会重复执行。 */
  async cancelAll(): Promise<void> {
    this.controller.abort()
    while (this.pending.size) {
      await Promise.all([...this.pending])
    }
  }
}
