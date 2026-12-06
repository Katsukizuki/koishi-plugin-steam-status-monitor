/**
 * 成就轮询、结束补偿与通知编排。
 *
 * 对应原插件 src/application/services/achievement_tracking.py，并实现 SessionService 需要的 AchievementHooks。
 * 与原实现的差别：首次成就查询移到会话锁外（后台任务），避免网络请求堵住状态推进；
 * 所有裸 print 改走脱敏日志；任务由 AbortController 管理，卸载时可整体取消。
 */
import { pyStr } from '../../domain/pyCompat.js'
import { inQuietHours } from '../../domain/quietHours.js'
import type { NotifyTarget } from '../../domain/notifyTarget.js'
import { isValidGroupId } from '../../domain/notifyTarget.js'
import type { Clock } from '../ports/clock.js'
import type { Logger } from '../../infrastructure/logging/logger.js'
import type { MessageElement, Messenger } from '../ports/messenger.js'
import { image, text } from '../ports/messenger.js'
import type { RenderResources } from '../../infrastructure/render/resources.js'
import { fetchAchievementIcon, renderAchievementCard } from '../../infrastructure/render/achievementCard.js'
import type { AchievementService } from './achievementService.js'
import type { AchievementHooks } from '../monitoring/sessionService.js'
import type { AchievementFilter, AchievementRuntime } from '../ports/achievements.js'
import type { MonitorState } from '../state/monitorState.js'
import { BackgroundTasks } from '../support/async.js'

const PERIODIC_INTERVAL_SECONDS = 1200
const DELAYED_FINAL_SECONDS = 300
const FAILURE_BLACKLIST_THRESHOLD = 10
const DEFAULT_MAX_NOTIFICATIONS = 5

export interface AchievementTrackerSettings {
  notifySendText: boolean
  notifySendImage: boolean
  notifyQuietHours: string
  maxAchievementNotifications?: number
}

export interface AchievementTrackerDeps {
  state: MonitorState
  service: AchievementService
  settings: () => AchievementTrackerSettings
  clock: Clock
  logger: Logger
  messenger: Messenger
  resources: RenderResources
}

const taskKey = (groupId: string, sid: string, gameid: string): string => `${groupId}\u0000${sid}\u0000${gameid}`

export class AchievementTracker implements AchievementRuntime, AchievementHooks {
  private readonly deps: AchievementTrackerDeps
  private readonly snapshots = new Map<string, Set<string>>()
  private readonly pollTasks = new Map<string, AbortController>()
  private readonly failCount = new Map<string, number>()
  private readonly background = new BackgroundTasks({
    onError: (error) => this.deps.logger.error(`[成就] 后台任务异常: ${error}`),
  })

  constructor(deps: AchievementTrackerDeps) {
    this.deps = deps
  }

  /** SessionService 开局后调用：只登记后台任务，首查不占用会话锁。 */
  ensurePoll(groupId: string, sid: string, gameid: string, playerName: string, gameName: string): Promise<void> {
    const key = taskKey(groupId, sid, gameid)
    if (this.pollTasks.has(key) || this.deps.service.isBlacklisted(gameid)) return Promise.resolve()
    const controller = new AbortController()
    this.pollTasks.set(key, controller)
    this.background.spawn(async (signal) => {
      try {
        const initial = await this.deps.service.getPlayerAchievements(groupId, sid, Number(gameid), gameName, signal)
        if (initial === null || signal.aborted) return
        this.snapshots.set(key, new Set(initial))
        await this.periodicCheck(groupId, sid, gameid, playerName, gameName, key, controller.signal)
      } catch (error) {
        if (!signal.aborted) this.deps.logger.error(`[成就定时对比] group_id=${groupId} sid=${sid} gameid=${gameid} 异常: ${error}`)
      } finally {
        if (this.pollTasks.get(key) === controller) this.pollTasks.delete(key)
      }
    }, `achievement:${key}`)
    return Promise.resolve()
  }

  /** 一局结束：停掉轮询、清缓存，并把结束瞬间的旧快照交给延迟补偿。 */
  onSessionClosed(groupId: string, sid: string, gameid: string): unknown[] | null {
    const key = taskKey(groupId, sid, gameid)
    this.pollTasks.get(key)?.abort()
    this.pollTasks.delete(key)
    const snapshot = this.snapshots.get(key) ?? null
    this.snapshots.delete(key)
    this.deps.service.clearGameAchievements(groupId, sid, gameid)
    return snapshot ? [...snapshot] : null
  }

  /** 延迟 300 秒的冗余检查；若同一 key 已被新会话占用则不做清理。 */
  delayedFinalCheck(
    groupId: string,
    sid: string,
    gameid: string,
    playerName: string,
    gameName: string,
    achievementsA: unknown[] | null,
  ): void {
    const key = taskKey(groupId, sid, gameid)
    this.background.spawn(async (signal) => {
      await this.deps.clock.sleep(DELAYED_FINAL_SECONDS * 1000, signal)
      if (this.deps.service.isBlacklisted(gameid)) return
      const baseline = achievementsA ?? (this.snapshots.get(key) ? [...this.snapshots.get(key)!] : null)
      const current = await this.deps.service.getPlayerAchievements(groupId, sid, Number(gameid), gameName, signal)
      if (current === null) {
        this.recordFailure(gameid, gameName)
        return
      }
      let delivered = true
      if (baseline !== null) {
        const unlocked = new Set([...current].filter((item) => !baseline.includes(item)))
        if (unlocked.size) {
          delivered = await this.notifyNewAchievements(groupId, sid, playerName, gameid, gameName, unlocked, signal)
        }
      }
      if (this.pollTasks.has(key)) return
      if (delivered) {
        this.snapshots.delete(key)
        this.deps.service.clearGameAchievements(groupId, sid, gameid)
      }
    }, `achievement-final:${key}`)
  }

  private async periodicCheck(
    groupId: string,
    sid: string,
    gameid: string,
    playerName: string,
    gameName: string,
    key: string,
    signal: AbortSignal,
  ): Promise<void> {
    for (;;) {
      await this.deps.clock.sleep(PERIODIC_INTERVAL_SECONDS * 1000, signal)
      if (this.deps.service.isBlacklisted(gameid)) return
      const previous = this.snapshots.get(key) ?? null
      const current = await this.deps.service.getPlayerAchievements(groupId, sid, Number(gameid), gameName, signal)
      if (current === null) {
        if (this.recordFailure(gameid, gameName)) return
        continue
      }
      if (previous !== null) {
        const unlocked = new Set([...current].filter((item) => !previous.has(item)))
        if (unlocked.size) {
          const delivered = await this.notifyNewAchievements(groupId, sid, playerName, gameid, gameName, unlocked, signal)
          if (delivered) this.snapshots.set(key, new Set(current))
        }
      }
    }
  }

  private recordFailure(gameid: string, gameName: string): boolean {
    const now = this.deps.clock.nowDate()
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    const key = `${pyStr(gameid)}\u0000${day}`
    const count = (this.failCount.get(key) ?? 0) + 1
    this.failCount.set(key, count)
    if (count < FAILURE_BLACKLIST_THRESHOLD) return false
    const added = this.deps.service.addToBlacklist(gameid, gameName)
    this.deps.logger.info(`[成就黑名单] 游戏 ${gameid} 当天累计获取失败10次${added ? '，已加入黑名单' : '，已在黑名单中'}`)
    return true
  }

  /** 返回 true 表示已消费（含静默 / 无目标 / 发送成功），false 表示需要保留快照以便重试。 */
  async notifyNewAchievements(
    groupId: string,
    steamid: string,
    playerName: string,
    gameid: string,
    gameName: string,
    newAchievements: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!newAchievements.size) return true
    const settings = this.deps.settings()
    if (inQuietHours(settings.notifyQuietHours, this.deps.clock.nowDate())) return true
    if (this.deps.state.groupAchievementEnabled.get(groupId) === false) return true
    const limit = settings.maxAchievementNotifications ?? DEFAULT_MAX_NOTIFICATIONS
    const toNotify = [...newAchievements].slice(0, Math.max(0, limit))
    const details = await this.deps.service.getAchievementDetails(groupId, Number(gameid), 'schinese', this.deps.service.apiKey, steamid, signal)
    for (const detail of Object.values(details)) detail.gameName = gameName
    const targets = this.targets(groupId, steamid)
    if (!targets.length) return false
    const elements: MessageElement[] = []
    if (settings.notifySendText) elements.push(text(`🏆【${playerName}】在 ${gameName} 解锁成就：`))
    if (settings.notifySendImage && Object.keys(details).length) {
      const unlocked = (await this.deps.service.getPlayerAchievements(groupId, steamid, Number(gameid), gameName, signal)) ?? this.snapshots.get(taskKey(groupId, steamid, gameid)) ?? new Set<string>()
      const icons = new Map<string, Awaited<ReturnType<typeof fetchAchievementIcon>> | null>()
      for (const apiName of toNotify) icons.set(apiName, details[apiName] ? await fetchAchievementIcon(details[apiName]!, this.deps.resources) : null)
      const png = await renderAchievementCard({
        achievementDetails: details,
        newAchievements: toNotify,
        playerName,
        unlockedSet: unlocked,
        icons,
        resources: this.deps.resources,
        now: this.deps.clock.nowDate(),
      })
      elements.push(image(png))
    }
    if (!elements.length) return false
    const results = await Promise.all(targets.map((target) => this.deps.messenger.send(target, elements).then(() => true, () => false)))
    return results.every(Boolean)
  }

  private targets(groupId: string, steamid: string): NotifyTarget[] {
    const state = this.deps.state
    const result: NotifyTarget[] = []
    const primary = state.notifyTargets.get(groupId)
    if (primary && state.isMonitorEnabled(groupId)) result.push(primary)
    for (const pushGroup of state.pushGroups.get(steamid) ?? []) {
      const target = state.notifyTargets.get(pushGroup)
      if (target && state.isMonitorEnabled(pushGroup) && !result.some((item) => item.channelId === target.channelId && item.platform === target.platform && item.selfId === target.selfId)) result.push(target)
    }
    return result.filter((target) => isValidGroupId(target.channelId))
  }

  private matches(key: string, filter?: AchievementFilter): boolean {
    if (!filter || (filter.groupId === undefined && filter.steamId === undefined)) return true
    const [groupId, steamid] = key.split('\u0000')
    return (filter.groupId === undefined || filter.groupId === groupId)
      && (filter.steamId === undefined || filter.steamId === steamid)
  }

  cancelTasks(filter?: AchievementFilter): number {
    let cancelled = 0
    for (const [key, controller] of this.pollTasks) {
      if (!this.matches(key, filter)) continue
      controller.abort()
      this.pollTasks.delete(key)
      cancelled++
    }
    return cancelled
  }

  forget(filter?: AchievementFilter): void {
    for (const key of [...this.pollTasks.keys()]) {
      if (this.matches(key, filter)) this.cancelTasks({ groupId: key.split('\u0000')[0], steamId: key.split('\u0000')[1] })
    }
    for (const key of [...this.snapshots.keys()]) {
      if (!this.matches(key, filter)) continue
      const [groupId, steamid, gameid] = key.split('\u0000')
      this.snapshots.delete(key)
      this.deps.service.clearGameAchievements(groupId!, steamid!, gameid!)
    }
    for (const key of [...this.failCount.keys()]) {
      if (!this.matches(key, filter)) continue
      this.failCount.delete(key)
    }
  }

  isBlacklisted(gameid: string): boolean {
    return this.deps.service.isBlacklisted(gameid)
  }

  addToBlacklist(gameid: string, gameName: string): boolean {
    return this.deps.service.addToBlacklist(gameid, gameName)
  }

  purge(appids: readonly unknown[]): void {
    this.deps.service.purgeRuntimeState(appids, this.failCount)
  }

  async cancelAll(): Promise<void> {
    for (const controller of this.pollTasks.values()) controller.abort()
    this.pollTasks.clear()
    await this.background.cancelAll()
  }

  async whenIdle(): Promise<void> {
    await this.background.whenIdle()
  }
}
