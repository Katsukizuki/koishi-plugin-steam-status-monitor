/**
 * 轮询引擎：启动后的初始化基线、整分钟对齐的主循环、卸载时停止。
 *
 * 对应原插件 src/application/services/polling_tracking.py（init_poll_time_once、
 * global_poll_and_log_loop、_fetch_statuses_while_ticking）以及插件启动时“自动恢复各群轮询”的那段逻辑。
 *
 * 每一轮的顺序与原实现一致：
 *   收集各群到点的 SteamID（跨群去重）→ 按分钟的钩子（每日排行榜推送）→ 节流落盘 →
 *   结算到期的会话并立即 flush 通知 → 一次批量查询（查询期间每秒继续结算到期会话）→
 *   各群并行做状态变更检测 → 结算下线防抖 → 再 flush → 40 秒后统一输出日志。
 *
 * 定时器与休眠都经由注入的 Scheduler / Clock，卸载时 stop() 取消定时器、中止在途的一轮并强制落盘。
 */
import { isAbortError } from '../ports/clock.js'
import type { Clock, Scheduler } from '../ports/clock.js'
import { formatError } from '../../infrastructure/logging/redact.js'
import type { Logger } from '../../infrastructure/logging/logger.js'
import { pyStr } from '../../domain/pyCompat.js'
import type { PlayerSnapshot } from '../../domain/types.js'
import type { MonitorSettings } from '../state/monitorSettings.js'
import type { MonitorState } from '../state/monitorState.js'
import type { PersistenceCoordinator } from '../persistence/persistenceCoordinator.js'
import type { NotificationPipeline } from '../notifications/notificationPipeline.js'
import type { SessionService } from './sessionService.js'
import type { PresenceTracker } from './presenceTracker.js'
import type { StatusChangeTracker } from './statusChangeTracker.js'

/** 启动后延迟这么久做一次全员初始化轮询。 */
export const INIT_POLL_DELAY_SECONDS = 10
/** 一轮结束后等待的秒数（统一输出日志的缓冲）。 */
export const ROUND_TAIL_SECONDS = 40
/** 主循环异常后等待的秒数。 */
const ERROR_RETRY_SECONDS = 5
/** 查询 Steam 期间每隔这么久结算一次到期的会话。 */
const TICK_INTERVAL_SECONDS = 1
const LOG_RULE = '='.repeat(53)

export interface MonitorEngineHooks {
  /** 每轮在节流落盘之前调用，接入“按分钟检查”的逻辑（每日排行榜推送）。 */
  onMinute?: (now: Date, signal: AbortSignal) => Promise<void> | void
  /** 初始化轮询结束后调用（无论是否成功）。 */
  onInitialized?: () => Promise<void> | void
}

export interface MonitorEngineDeps {
  state: MonitorState
  clock: Clock
  scheduler: Scheduler
  logger: Logger
  settings: () => MonitorSettings
  detailedPollLog: () => boolean
  steam: {
    fetchPlayerStatusesBatch(
      steamIds: readonly string[],
      retry?: number,
      signal?: AbortSignal,
    ): Promise<Map<string, PlayerSnapshot>>
  }
  tracker: StatusChangeTracker
  sessions: Pick<SessionService, 'tickDue'>
  pipeline: Pick<NotificationPipeline, 'flushPendingEndNotifications'>
  presence: Pick<PresenceTracker, 'settlePendingOffline'>
  persistence: Pick<PersistenceCoordinator, 'flushIfDue' | 'flushNow'>
  hooks?: MonitorEngineHooks
}

/**
 * 插件启动时恢复各群的轮询：有投递目标、有名单且监控开关未关闭的群重新进入运行集合
 * （对应原插件 __init__ 里“重启后自动恢复所有群的轮询”）。
 */
export function resumeRunningGroups(state: MonitorState, hasApiKey: boolean): string[] {
  const resumed: string[] = []
  if (!hasApiKey || state.groupSteamIds.size === 0 || state.notifyTargets.size === 0) return resumed
  for (const groupId of state.notifyTargets.keys()) {
    if (state.groupSteamIds.has(groupId) && state.isMonitorEnabled(groupId)) {
      state.runningGroups.add(groupId)
      resumed.push(groupId)
    }
  }
  return resumed
}

export class MonitorEngine {
  private readonly deps: MonitorEngineDeps
  private controller: AbortController | null = null
  private readonly timers: (() => void)[] = []
  private readonly inflight = new Set<Promise<void>>()
  private readonly lastRoundLogs: [string, string][] = []

  constructor(deps: MonitorEngineDeps) {
    this.deps = deps
  }

  get isRunning(): boolean {
    return this.controller !== null
  }

  /** 启动：延迟 10 秒做初始化轮询，并在下一个整分钟开始主循环。重复调用无效。 */
  start(): void {
    if (this.controller) return
    const controller = new AbortController()
    this.controller = controller
    this.track(this.initPoll(controller.signal))
    this.scheduleNextMinute(controller)
  }

  /** 停止：取消定时器、中止在途的一轮、等它退出，最后强制落盘。 */
  async stop(): Promise<void> {
    const controller = this.controller
    if (!controller) return
    this.controller = null
    for (const cancel of this.timers) cancel()
    this.timers.length = 0
    controller.abort()
    await Promise.allSettled([...this.inflight])
    this.inflight.clear()
    await this.deps.persistence.flushNow()
  }

  private track(promise: Promise<void>): void {
    this.inflight.add(promise)
    const done = (): void => {
      this.inflight.delete(promise)
    }
    void promise.then(done, done)
  }

  private scheduleNextMinute(controller: AbortController): void {
    if (controller.signal.aborted) return
    const nowMs = this.deps.clock.nowMs()
    const nextMinute = (Math.floor(nowMs / 60_000) + 1) * 60_000
    const cancel = this.deps.scheduler.setTimeout(() => {
      this.track(this.runRound(controller))
    }, Math.max(0, nextMinute - nowMs))
    this.timers.push(cancel)
  }

  /** 启动后 10 秒内做一次全员初始化轮询：建立每个群的状态基线，不推送。 */
  private async initPoll(signal: AbortSignal): Promise<void> {
    const { state, clock, logger } = this.deps
    try {
      await clock.sleep(INIT_POLL_DELAY_SECONDS * 1000, signal)
      // Steam 状态查询按 SteamID 去重，但状态基线必须按群分别建立
      const uniqueSids = new Set<string>()
      for (const [groupId, steamIds] of state.groupSteamIds) {
        if (!state.isMonitorEnabled(groupId)) continue
        for (const sid of steamIds) uniqueSids.add(sid)
      }
      const statusMap = uniqueSids.size
        ? await this.deps.steam.fetchPlayerStatusesBatch([...uniqueSids], undefined, signal)
        : new Map<string, PlayerSnapshot>()
      const allLogs: string[] = []
      for (const [groupId, steamIds] of state.groupSteamIds) {
        if (!state.isMonitorEnabled(groupId)) continue
        const groupLines: string[] = []
        for (const sid of steamIds) {
          // 状态基线按群保存；即使同一玩家属于多个群，也必须逐群初始化
          const message = await this.deps.tracker.checkStatusChange(groupId, {
            singleSid: sid,
            statusOverride: statusMap.get(sid) ?? null,
            skipPush: true,
          })
          if (message) groupLines.push(message)
        }
        if (groupLines.length) allLogs.push(`群${groupId}：\n${groupLines.join('\n')}`)
      }
      if (allLogs.length) {
        logger.info(`====== Steam状态监控初始化日志 ======\n${allLogs.join('\n')}\n${LOG_RULE}`)
      }
    } catch (error) {
      if (signal.aborted || isAbortError(error)) return
      logger.error(`[SteamStatusMonitor] 初始化轮询异常: ${formatError(error)}`)
    } finally {
      // init 完成（含异常）后清空；后续正常轮询不再跳过播报
      state.startupStaleGroups.clear()
      await this.deps.hooks?.onInitialized?.()
    }
  }

  private async runRound(controller: AbortController): Promise<void> {
    const { clock, logger } = this.deps
    const signal = controller.signal
    try {
      await this.round(signal)
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        logger.info('[SteamStatusMonitor] 主轮询循环已取消')
        return
      }
      // 其它异常：保留信息后继续循环，防止单次异常导致轮询彻底失效
      logger.error(`[SteamStatusMonitor] 主轮询循环异常，${ERROR_RETRY_SECONDS} 秒后继续: ${formatError(error)}`)
      try {
        await clock.sleep(ERROR_RETRY_SECONDS * 1000, signal)
      } catch {
        return
      }
    }
    this.scheduleNextMinute(controller)
  }

  /** 主循环的一轮。 */
  private async round(signal: AbortSignal): Promise<void> {
    const { state, clock, logger } = this.deps
    // 0 秒：跨群收集所有到点的 SteamID，合并为一次批量查询（N 群 = 1 次 API 调用 + 自动去重）
    const now = Math.trunc(clock.nowSeconds())
    const groupSids = new Map<string, string[]>()
    const allSids = new Set<string>()
    for (const groupId of state.runningGroups) {
      // 只轮询已启动的群，避免未启动群残留轮询
      if (!state.isMonitorEnabled(groupId)) continue
      const nextPoll = state.ensureNextPoll(groupId)
      const due = [...new Set(state.steamIdsOf(groupId).filter((sid) => now >= (nextPoll.get(sid) ?? 0)))]
      if (due.length === 0) continue
      groupSids.set(groupId, due)
      for (const sid of due) allSids.add(sid)
    }

    // 注意：这个钩子必须放在下面的“本轮无到点”跳过之前，否则当没有玩家需要轮询时会错过
    await this.deps.hooks?.onMinute?.(clock.nowDate(), signal)
    // 节流保存：本轮有脏数据且超过间隔则落盘
    try {
      await this.deps.persistence.flushIfDue()
    } catch (error) {
      logger.error(`[SteamStatusMonitor] 节流保存失败: ${formatError(error)}`)
    }
    // 离线玩家可能数十分钟才再入轮询，deadline 必须每分钟单独检查。
    // 必须在 Steam 请求之前结算并立刻 flush，否则超时会把结束卡拖到下一局开始才发出。
    await this.deps.sessions.tickDue(now)
    await this.deps.pipeline.flushPendingEndNotifications()
    if (groupSids.size === 0) {
      // 本轮无到点，跳过
      await clock.sleep(ROUND_TAIL_SECONDS * 1000, signal)
      return
    }

    // 一次批量查询所有到点 SteamID（去重）
    const statusMap = await this.fetchStatusesWhileTicking([...allSids], signal)
    // 各群并行处理状态变更检测
    const groupTasks = [...groupSids].map(([groupId, sids]) => this.queryOneGroup(groupId, sids, statusMap))
    const results = await Promise.allSettled(groupTasks)
    for (const result of results) {
      if (result.status === 'rejected') logger.error(`[轮询] 群处理异常: ${formatError(result.reason)}`)
    }
    // 本轮快照已刷新 last_seen_offline_at，再结算下线待定：
    // 避免用上一轮旧快照在窗口末尾误报离线，也避免重启后首轮快照前误结算
    this.deps.presence.settlePendingOffline(Math.trunc(clock.nowSeconds()))
    // 统一 flush 本轮收集的所有通知（开始游戏 + 延迟退出的结束游戏 + 上下线），合并发送
    await this.deps.pipeline.flushPendingEndNotifications()
    await clock.sleep(ROUND_TAIL_SECONDS * 1000, signal)

    // 40 秒统一输出日志
    if (this.lastRoundLogs.length) {
      if (this.deps.detailedPollLog()) {
        const allLogs = this.lastRoundLogs.map(([groupId, log]) => `群${groupId}：\n${log}`)
        logger.info(`====== Steam状态监控轮询日志 ======\n${allLogs.join('\n')}\n${LOG_RULE}`)
      } else {
        logger.info('周期轮询成功')
      }
    }
    this.lastRoundLogs.length = 0
  }

  /** 一个群：对本轮到点的每个玩家做状态变更检测，收集日志行。 */
  private async queryOneGroup(
    groupId: string,
    sids: readonly string[],
    statusMap: ReadonlyMap<string, PlayerSnapshot>,
  ): Promise<void> {
    if (!this.deps.state.isMonitorEnabled(groupId)) return
    const roundLines: string[] = []
    const results = await Promise.allSettled(
      sids.map((sid) =>
        this.deps.tracker.checkStatusChange(groupId, { singleSid: sid, statusOverride: statusMap.get(sid) ?? null }),
      ),
    )
    for (const result of results) {
      if (result.status === 'rejected') {
        this.deps.logger.error(`[轮询] check_status_change 异常: ${formatError(result.reason)} (gid=${pyStr(groupId)})`)
        continue
      }
      if (result.value) roundLines.push(result.value)
    }
    if (roundLines.length) this.lastRoundLogs.push([pyStr(groupId), roundLines.join('\n')])
  }

  /** 拉取 Steam 状态期间继续结算到期会话，避免超时把结束卡堵住。 */
  private async fetchStatusesWhileTicking(
    steamIds: readonly string[],
    signal: AbortSignal,
  ): Promise<Map<string, PlayerSnapshot>> {
    if (steamIds.length === 0) return new Map()
    let settled = false
    const guarded = this.deps.steam.fetchPlayerStatusesBatch(steamIds, undefined, signal).then(
      (value) => {
        settled = true
        return value
      },
      (error: unknown) => {
        settled = true
        throw error
      },
    )
    while (!settled) {
      const outcome = await Promise.race([
        guarded.then(() => 'settled' as const),
        this.deps.clock.sleep(TICK_INTERVAL_SECONDS * 1000, signal).then(() => 'tick' as const),
      ])
      if (outcome === 'settled' || settled) break
      await this.deps.sessions.tickDue(Math.trunc(this.deps.clock.nowSeconds()))
      await this.deps.pipeline.flushPendingEndNotifications()
    }
    return guarded
  }
}
