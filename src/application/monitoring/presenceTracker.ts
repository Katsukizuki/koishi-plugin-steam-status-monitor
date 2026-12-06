/**
 * 在线 / 离线状态跟踪：personastate 与游戏会话正交，不在 session 状态机里判定。
 *
 * 对应原插件 src/application/services/status_change_tracking.py 里的 _track_presence、
 * _clamp_recheck_poll、_settle_pending_offline_presence、_clamp_pending_recheck、_enqueue_presence。
 *
 * - 上线转换：推「已上线」（本轮开局已隐含上线的除外），并记录在线起始时间。
 * - 下线转换：不即推——进 180 秒防抖待定，由主循环在本轮快照处理完后结算；
 *   窗口内回归上线则取消推送并恢复在线起始计时。
 * - 多群：待定按 SteamID 全局合并，保留最早 detectedAt / deadline 与已有在线时长。
 * - skipPush（启动基线 / 陈旧群）：绝不删除其他群已建立的待定，只刷新离线观测时间。
 * - 防抖待定存在时钳制该玩家的复查轮询（离线自然档位 3-30 分钟赶不上窗口）。
 */
import { pyStr, pyTruthy } from '../../domain/pyCompat.js'
import {
  PRESENCE_OFFLINE_DEBOUNCE_SECONDS,
  PRESENCE_RECHECK_INTERVAL_SECONDS,
  PRESENCE_OFFLINE_SUPPRESS_SECONDS,
  PRESENCE_PENDING_MAX_STALE_SECONDS,
  PRESENCE_SETTLE_FRESHNESS_SECONDS,
  isOnline,
  presenceTransition,
} from '../../domain/monitoring/presence.js'
import type { PresenceKind } from '../../domain/monitoring/presence.js'
import type { SessionEvent } from '../../domain/monitoring/session.js'
import type { PlayerSnapshot } from '../../domain/types.js'
import type { NotificationItem } from '../state/notificationItem.js'
import type { MonitorState } from '../state/monitorState.js'

export interface PresenceSettings {
  enableUserOnlineNotify: boolean
  enableUserOfflineNotify: boolean
  notifySendText: boolean
  notifySendImage: boolean
}

export interface PresenceTrackerOptions {
  state: MonitorState
  settings: () => PresenceSettings
  /** 在线状态变化后立即落盘（对应 _save_presence_state）。 */
  savePresence: () => void
  enqueue: (groupId: string, items: NotificationItem[]) => void
}

const avatarOf = (status: PlayerSnapshot): string | null => (pyTruthy(status.avatarfull) ? pyStr(status.avatarfull) : pyTruthy(status.avatar) ? pyStr(status.avatar) : null)

export class PresenceTracker {
  private readonly state: MonitorState
  private readonly settings: () => PresenceSettings
  private readonly savePresence: () => void
  private readonly enqueue: (groupId: string, items: NotificationItem[]) => void

  constructor(options: PresenceTrackerOptions) {
    this.state = options.state
    this.settings = options.settings
    this.savePresence = options.savePresence
    this.enqueue = options.enqueue
  }

  /** 处理一次观测产生的在线状态转换。nextPoll 是该群“sid → 下次轮询时刻”的表，会被就地钳制。 */
  track(
    groupId: string,
    sid: string,
    previous: PlayerSnapshot | null | undefined,
    status: PlayerSnapshot,
    events: readonly SessionEvent[],
    playerName: string,
    now: number,
    skipPush: boolean,
    nextPoll: Map<string, number>,
  ): void {
    const state = this.state
    const transition = presenceTransition(previous, status)
    const onlineSince = state.presenceOnlineSince
    const pending = state.presencePendingOffline
    const settledAt = state.presenceSettledOfflineAt
    const key = pyStr(sid)

    if (transition === null) {
      if (isOnline(status)) {
        if (pending.has(key)) {
          // 待定未结算但快照已在线：上游写新基线等场景，直接取消
          pending.delete(key)
          this.savePresence()
        }
        settledAt.delete(key)
        if (!onlineSince.has(key)) {
          onlineSince.set(key, now)
          this.savePresence()
        }
      } else if (pending.has(key)) {
        // 无转换的离线复查：只刷新新鲜度，不重建、不覆盖
        pending.get(key)!.lastSeenOfflineAt = now
      }
      this.clampRecheckPoll(key, now, nextPoll)
      return
    }

    if (transition.kind === 'online') {
      const restored = pending.get(key) ?? null
      if (restored !== null) {
        pending.delete(key)
        this.savePresence()
      }
      // 窗口内回归：在线时长从原始起算时刻连续计算
      if (restored !== null && restored.onlineSince !== null && restored.onlineSince !== undefined) {
        onlineSince.set(key, restored.onlineSince)
      } else if (!onlineSince.has(key)) {
        onlineSince.set(key, now)
      }
      settledAt.delete(key)
      if (restored !== null) {
        // 群里从没见过「已离线」，回归后单独推「已上线」是噪音，静默取消
        return
      }
      if (skipPush) return
      if (events.some((event) => event.kind === 'started')) return
      if (!this.settings().enableUserOnlineNotify) return
      // 用全局 onlineSince 作事件键：多群 / 联动推送共用同一去重键
      this.enqueuePresence(groupId, key, playerName, onlineSince.get(key) ?? now, 'online', null, avatarOf(status))
      return
    }

    // 下线转换：进入 180 秒防抖待定（多群合并，不覆盖已有时长 / 截止时间）
    const existing = pending.get(key) ?? null
    if (!this.settings().enableUserOfflineNotify) {
      // 开关关闭：不建待定，已有待定也直接取消
      if (existing !== null) {
        pending.delete(key)
        this.savePresence()
      }
      onlineSince.delete(key)
      this.clampRecheckPoll(key, now, nextPoll)
      return
    }

    if (skipPush) {
      // 启动基线 / 陈旧群：只刷新最后离线观测时间，绝不删除其他群已建立的待定
      if (existing !== null) {
        existing.lastSeenOfflineAt = now
        if ((existing.onlineSince === null || existing.onlineSince === undefined) && onlineSince.has(key)) {
          const start = onlineSince.get(key)!
          onlineSince.delete(key)
          existing.onlineSince = start
          existing.onlineMinutes = Math.max(0, (now - start) / 60)
        }
        this.savePresence()
      }
      this.clampRecheckPoll(key, now, nextPoll)
      return
    }

    const startedAt = onlineSince.has(key) ? (onlineSince.get(key) as number) : null
    if (startedAt !== null) onlineSince.delete(key)
    const lastSettled = settledAt.get(key) ?? null
    if (existing === null && startedAt === null && lastSettled !== null && now - lastSettled <= PRESENCE_OFFLINE_SUPPRESS_SECONDS) {
      // 本次离线已由其他群结算；本群只是基线滞后，避免重复推送
      this.clampRecheckPoll(key, now, nextPoll)
      return
    }

    if (existing !== null) {
      existing.lastSeenOfflineAt = now
      if ((existing.onlineSince === null || existing.onlineSince === undefined) && startedAt !== null) {
        existing.onlineSince = startedAt
        existing.onlineMinutes = Math.max(0, (now - startedAt) / 60)
      }
      if (!pyTruthy(existing.name) || existing.name === key) existing.name = playerName
      if (!pyTruthy(existing.avatarUrl)) existing.avatarUrl = avatarOf(status)
    } else {
      pending.set(key, {
        detectedAt: now,
        deadline: now + PRESENCE_OFFLINE_DEBOUNCE_SECONDS,
        lastSeenOfflineAt: now,
        onlineSince: startedAt,
        onlineMinutes: startedAt !== null ? Math.max(0, (now - startedAt) / 60) : null,
        name: playerName,
        avatarUrl: avatarOf(status),
      })
    }
    this.savePresence()
    this.clampRecheckPoll(key, now, nextPoll)
  }

  /** 防抖窗口内把该玩家的下次轮询钳到 60 秒，确保窗口结束前有新鲜快照。 */
  clampRecheckPoll(key: string, now: number, nextPoll: Map<string, number>): void {
    if (!this.state.presencePendingOffline.has(key)) return
    const recheckAt = now + PRESENCE_RECHECK_INTERVAL_SECONDS
    if ((nextPoll.get(key) ?? 0) > recheckAt) nextPoll.set(key, recheckAt)
  }

  /**
   * 结算到期的下线防抖待定：对监控该玩家的运行中群入队 offline 通知。
   * 由主循环在本轮快照处理完之后调用。
   */
  settlePendingOffline(now: number): void {
    const state = this.state
    const pending = state.presencePendingOffline
    if (!pending.size) return
    const onlineSince = state.presenceOnlineSince
    const settledAt = state.presenceSettledOfflineAt
    for (const [sid, settledTime] of [...settledAt]) {
      if (now - settledTime > PRESENCE_OFFLINE_SUPPRESS_SECONDS) settledAt.delete(sid)
    }

    const running = state.runningGroups
    let changed = false

    for (const key of [...pending.keys()]) {
      const item = pending.get(key)
      if (!item || typeof item !== 'object') {
        pending.delete(key)
        changed = true
        continue
      }
      if (now < (item.deadline ?? 0)) continue

      if (!this.settings().enableUserOfflineNotify) {
        pending.delete(key)
        onlineSince.delete(key)
        settledAt.set(key, now)
        changed = true
        continue
      }

      const lastSeen = pyTruthy(item.lastSeenOfflineAt) ? item.lastSeenOfflineAt : pyTruthy(item.detectedAt) ? item.detectedAt : 0
      const age = now - Math.trunc(lastSeen)
      if (age > PRESENCE_SETTLE_FRESHNESS_SECONDS) {
        if (age > PRESENCE_PENDING_MAX_STALE_SECONDS) {
          // 长时间没有新鲜离线证据（API 持续失败 / 玩家已回归但基线未知）
          pending.delete(key)
          onlineSince.delete(key)
          changed = true
        } else {
          // 等下一轮新鲜快照；同时把复查轮询钳到 60 秒
          this.clampPendingRecheck(key, now)
        }
        continue
      }

      pending.delete(key)
      onlineSince.delete(key)
      settledAt.set(key, now)
      changed = true

      for (const [groupId, steamIds] of state.groupSteamIds) {
        const gid = pyStr(groupId)
        if (!running.has(gid)) continue
        if (!state.isMonitorEnabled(gid)) continue
        if (!steamIds.some((id) => pyStr(id) === key)) continue
        this.enqueuePresence(
          groupId,
          key,
          pyTruthy(item.name) ? pyStr(item.name) : key,
          pyTruthy(item.detectedAt) ? item.detectedAt : now,
          'offline',
          item.onlineMinutes ?? null,
          item.avatarUrl ?? null,
        )
      }
    }

    if (changed) this.savePresence()
  }

  /** 待定因新鲜度不足被推迟时，把所有运行中监控群的复查轮询钳到 60 秒。 */
  clampPendingRecheck(key: string, now: number): void {
    const state = this.state
    for (const [groupId, steamIds] of state.groupSteamIds) {
      const gid = pyStr(groupId)
      if (!state.runningGroups.has(gid)) continue
      if (!state.isMonitorEnabled(gid)) continue
      if (steamIds.some((id) => pyStr(id) === key)) {
        this.clampRecheckPoll(key, now, state.ensureNextPoll(groupId))
      }
    }
  }

  /** 在线状态通知入队，复用游戏通知的合并发送、去重与失败重试管线。 */
  enqueuePresence(
    groupId: string,
    sid: string,
    playerName: string,
    eventTime: number,
    kind: PresenceKind,
    onlineMinutes: number | null,
    avatarUrl: string | null = null,
  ): void {
    const settings = this.settings()
    // 文本与图片都关闭时没有可发送内容，直接丢弃
    if (!settings.notifySendText && !settings.notifySendImage) return
    this.enqueue(groupId, [
      {
        type: kind,
        sid,
        name: playerName,
        eventTime,
        onlineMinutes,
        avatarUrl,
      },
    ])
  }
}
