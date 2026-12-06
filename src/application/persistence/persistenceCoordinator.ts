/**
 * 持久化协调：把 MonitorState 里的数据按原有的粒度写进 Store，启动时再读回来。
 *
 * 对应原插件 src/infrastructure/persistence/plugin_data.py。原有两种落盘节奏保持不变：
 * - 名单、开关、投递目标、绑定、排行推送设置：改动后立即写；
 * - 按群的玩家状态、进行中的会话、在线状态、排行账本：走 300 秒节流（savePersistentData），
 *   在线状态变化时另外立即写一次。
 *
 * 所有写入排成一条队依次执行，保证“先改名单再改开关”这类顺序在数据库里也成立。
 * 单次写入失败只记一条告警，不打断监控。
 */
import type { Clock } from '../ports/clock.js'
import { formatError } from '../../infrastructure/logging/redact.js'
import type { Logger } from '../../infrastructure/logging/logger.js'
import { pyStr, pyTruthy } from '../../domain/pyCompat.js'
import { isValidGroupId, toNotifyTarget } from '../../domain/notifyTarget.js'
import type { GroupPlayerState, MonitorStore, SessionDump, StoredSnapshot } from '../ports/store.js'
import { emptySnapshot } from '../ports/store.js'
import type { RankingService } from '../ranking/rankingService.js'
import type { MonitorState } from '../state/monitorState.js'

/** 进行中会话的导出与恢复，由 SessionService 提供。 */
export interface SessionStoreAccess {
  dump(): SessionDump
  load(payload: SessionDump | null | undefined): void
}

/** 节流落盘的间隔（秒）。 */
export const SAVE_INTERVAL_SECONDS = 300
/** 群的存档早于插件启动时刻且超过这么久，就视为“停机期间遗留的旧数据”。 */
export const STALE_STATE_THRESHOLD_SECONDS = 3600

/**
 * 群的状态是否为插件停止期间遗留的旧数据（对应 _is_group_state_stale）。
 * 原实现比较的是状态文件的修改时间；这里用存档的落盘时间。
 */
export function isGroupStateStale(updatedAt: number | null, startupTime: number, now: number, threshold = STALE_STATE_THRESHOLD_SECONDS): boolean {
  if (updatedAt === null) return false
  return updatedAt < startupTime && now - updatedAt > threshold
}

export class PersistenceCoordinator {
  private readonly state: MonitorState
  private readonly store: MonitorStore
  private readonly clock: Clock
  private readonly logger: Logger
  private readonly ranking: RankingService
  private readonly sessions: SessionStoreAccess
  private readonly saveIntervalSeconds: number
  private queue: Promise<void> = Promise.resolve()
  private loadedSuccessfully = true

  constructor(options: {
    state: MonitorState
    store: MonitorStore
    clock: Clock
    logger: Logger
    ranking: RankingService
    sessions: SessionStoreAccess
    saveIntervalSeconds?: number
  }) {
    this.state = options.state
    this.store = options.store
    this.clock = options.clock
    this.logger = options.logger
    this.ranking = options.ranking
    this.sessions = options.sessions
    this.saveIntervalSeconds = options.saveIntervalSeconds ?? SAVE_INTERVAL_SECONDS
  }

  /** 依次执行一次写入；失败只告警。返回的 promise 永不拒绝。 */
  private write(label: string, action: () => Promise<void>): Promise<void> {
    if (!this.loadedSuccessfully) {
      this.logger.warn(`持久化数据未成功加载，跳过写入以避免覆盖现有数据: ${label}`)
      return Promise.resolve()
    }
    const run = this.queue.then(action, action)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run.catch((error: unknown) => {
      this.logger.warn(`保存 ${label} 失败: ${formatError(error)}`)
    })
  }

  /** 等待队列里尚未完成的写入（卸载前调用）。 */
  async whenIdle(): Promise<void> {
    await this.queue
  }

  /**
   * 启动时读出全部持久化数据。缺失或损坏的数据按“空”处理（对应原实现逐个文件 try/except 的做法）。
   * 读完后标记状态属于“停机期间遗留”的群，供首轮初始化跳过推送。
   */
  async load(): Promise<boolean> {
    const state = this.state
    const startupTime = this.clock.nowSeconds()
    let snapshot: StoredSnapshot
    try {
      snapshot = await this.store.load()
    } catch (error) {
      this.loadedSuccessfully = false
      this.logger.warn(`加载持久化数据失败，按空数据启动: ${formatError(error)}`)
      snapshot = emptySnapshot()
      return false
    }

    for (const [groupId, steamIds] of snapshot.groups) {
      if (!isValidGroupId(groupId)) continue
      state.groupSteamIds.set(groupId, [...steamIds])
    }
    for (const [sid, targets] of snapshot.pushGroups) state.pushGroups.set(pyStr(sid), [...targets])
    for (const [groupId, enabled] of snapshot.monitorEnabled) {
      if (isValidGroupId(groupId)) state.groupMonitorEnabled.set(groupId, Boolean(enabled))
    }
    for (const [groupId, enabled] of snapshot.achievementEnabled) {
      if (isValidGroupId(groupId)) state.groupAchievementEnabled.set(groupId, Boolean(enabled))
    }
    for (const [groupId, raw] of snapshot.notifyTargets) {
      const target = toNotifyTarget(raw)
      if (isValidGroupId(groupId) && target && isValidGroupId(target.channelId)) state.notifyTargets.set(groupId, target)
    }
    for (const [key, binding] of snapshot.bindings) {
      if (binding && pyTruthy(binding.sid)) state.bindings.set(key, { sid: pyStr(binding.sid), nickname: binding.nickname ?? '' })
    }
    for (const [sid, since] of snapshot.presence.onlineSince) {
      if (typeof since === 'number' && Number.isFinite(since)) state.presenceOnlineSince.set(pyStr(sid), since)
    }
    for (const [sid, pending] of snapshot.presence.pending) {
      if (pending && typeof pending === 'object') state.presencePendingOffline.set(pyStr(sid), pending)
    }
    for (const [groupId, saved] of snapshot.playerStates) {
      state.groupLastStates.set(groupId, new Map(saved.states))
      state.groupLastQuitTimes.set(
        groupId,
        new Map([...saved.quitTimes].map(([sid, times]) => [sid, new Map(times)])),
      )
      state.groupRecentGames.set(groupId, [...saved.recentGames])
      const stale = isGroupStateStale(saved.updatedAt, startupTime, startupTime)
      if (stale) state.startupStaleGroups.set(groupId, true)
    }
    this.sessions.load(snapshot.sessions)
    for (const [key, value] of snapshot.settings) state.settingsOverlay.set(key, value)
    state.rankPushGroups = [...snapshot.rankPush.groups]
    state.rankPushAll = snapshot.rankPush.all

    this.ranking.loadPlayRecords(snapshot.ranking.playRecords)
    this.ranking.loadSessionRecords(snapshot.ranking.sessionRecords)

    // 与原实现一致：上一次落盘时刻就是启动时刻，所以第一次节流落盘至少在启动 300 秒之后
    state.lastSaveTime = startupTime
    state.dataDirty = false
    this.loadedSuccessfully = true
    return true
  }

  /**
   * 节流落盘（对应 _save_persistent_data）：距上次落盘不足间隔时只标脏；
   * 否则（不论是否有脏数据）把按群状态、会话、在线状态与排行账本整体写一遍。force 为真时跳过间隔检查。
   */
  async savePersistentData(force = false): Promise<void> {
    const state = this.state
    const now = this.clock.nowSeconds()
    if (!force && now - state.lastSaveTime < this.saveIntervalSeconds) {
      state.dataDirty = true
      return
    }
    state.dataDirty = false
    state.lastSaveTime = now
    await this.writeAll(now)
  }

  /** 主循环每分钟调用：有脏数据且距上次落盘已满间隔才真正写盘。 */
  async flushIfDue(): Promise<void> {
    if (this.state.dataDirty && this.clock.nowSeconds() - this.state.lastSaveTime >= this.saveIntervalSeconds) {
      await this.savePersistentData(true)
    }
  }

  /** 卸载前强制落盘。 */
  async flushNow(): Promise<void> {
    this.state.lastSaveTime = this.clock.nowSeconds()
    await this.writeAll(this.state.lastSaveTime)
  }

  private async writeAll(now: number): Promise<void> {
    const state = this.state
    for (const groupId of state.groupSteamIds.keys()) {
      const entry: GroupPlayerState = {
        states: state.groupLastStates.get(groupId) ?? new Map(),
        quitTimes: state.groupLastQuitTimes.get(groupId) ?? new Map(),
        recentGames: state.groupRecentGames.get(groupId) ?? [],
        updatedAt: now,
      }
      await this.write(`群 ${groupId} 的玩家状态`, () => this.store.savePlayerState(groupId, entry))
    }
    await this.write('进行中的会话', () => this.store.saveSessions(this.sessions.dump()))
    this.savePresence()
    await this.saveRanking()
  }

  /** 在线状态变化后立即写，不走节流。 */
  savePresence(): Promise<void> {
    return this.write('在线状态', () =>
      this.store.savePresence(new Map(this.state.presenceOnlineSince), new Map(this.state.presencePendingOffline)),
    )
  }

  private async saveRanking(): Promise<void> {
    const ranking = this.ranking
    const nowDate = this.clock.nowDate()
    ranking.prunePlayRecords(nowDate)
    ranking.pruneSessionRecords(nowDate)
    await this.write('排行账本', () => this.store.saveRanking(ranking.playRecordsToJson(), ranking.sessionRecordsToJson()))
    ranking.markSessionsSaved()
  }

  saveGroups(): Promise<void> {
    return this.write('监控名单', () => this.store.saveGroups(this.state.groupSteamIds))
  }

  savePushGroups(): Promise<void> {
    return this.write('分发路由', () => this.store.savePushGroups(this.state.pushGroups))
  }

  saveSwitches(): Promise<void> {
    return this.write('群开关', () => this.store.saveSwitches(this.state.groupMonitorEnabled, this.state.groupAchievementEnabled))
  }

  saveNotifyTargets(): Promise<void> {
    return this.write('投递目标', () => this.store.saveNotifyTargets(this.state.notifyTargets))
  }

  saveBindings(): Promise<void> {
    return this.write('绑定', () => this.store.saveBindings(this.state.bindings))
  }

  saveRankPush(): Promise<void> {
    return this.write('排行推送设置', () => this.store.saveRankPush(this.state.rankPushGroups, this.state.rankPushAll))
  }

  saveSettings(): Promise<void> {
    return this.write('配置覆盖层', () => this.store.saveSettings(this.state.settingsOverlay))
  }
}
