/**
 * 监控运行状态的唯一所有者。
 *
 * 原插件把这些数据散放在插件对象的几十个属性上（group_steam_ids、playing_sessions、
 * _presence_pending_offline …）；这里收拢成一个对象，服务之间只通过它共享状态。
 * 它在插件的 apply() 里创建，插件顶层没有任何可变状态，因此热重载是安全的。
 *
 * 分组与原实现的对应关系见各字段注释。Map 的迭代顺序即插入顺序，对应 Python dict。
 */
import { pyStr, pyTruthy } from '../../domain/pyCompat.js'
import type { PlayerSnapshot } from '../../domain/types.js'
import type { NotifyTarget } from '../../domain/notifyTarget.js'
import type { PlayingSession, SessionMeta } from '../../domain/monitoring/session.js'
import type { PendingOffline, PlayerBinding } from '../ports/store.js'
import type { NotificationItem } from './notificationItem.js'

/** 会话表的键：(groupId, sid)。 */
export const sessionKey = (groupId: string, sid: string): string => `${groupId}\u0000${sid}`

/** 某个投递目标上的连续失败退避：次数与截止时刻（单调时钟，毫秒）。 */
export interface NotificationCooldown {
  attempts: number
  deadline: number
}

export class MonitorState {
  // ---------- 名单与开关（改动即落库） ----------

  /** groupId → 主监控的 SteamID 列表（原 group_steam_ids）。 */
  readonly groupSteamIds = new Map<string, string[]>()
  /** SteamID → 分发路由群列表（原 push_groups）。 */
  readonly pushGroups = new Map<string, string[]>()
  /** QQ 号或 `__remark:<sid>` → 绑定（原 _bind_data）。 */
  readonly bindings = new Map<string, PlayerBinding>()
  /** groupId → 投递目标（原 notify_sessions）。 */
  readonly notifyTargets = new Map<string, NotifyTarget>()
  /** 缺省视为开启。 */
  readonly groupMonitorEnabled = new Map<string, boolean>()
  readonly groupAchievementEnabled = new Map<string, boolean>()

  // ---------- 排行推送与配置覆盖层（改动即落库） ----------

  /** 开启了每日排行榜推送的群。 */
  rankPushGroups: string[] = []
  /** 每日排行榜是否推送给所有群。 */
  rankPushAll = false
  /** `/steam set` 写回的配置覆盖层（键与 Config 相同，值为 JSON）。 */
  readonly settingsOverlay = new Map<string, unknown>()

  // ---------- 只在内存里的调度状态 ----------

  /** 正在轮询的群（原 running_groups）。 */
  readonly runningGroups = new Set<string>()
  /** groupId → sid → 下次轮询时刻（原 next_poll_time）。 */
  readonly nextPollTime = new Map<string, Map<string, number>>()
  /** 插件重启后的首轮初始化里，状态属于“停止期间遗留的旧数据”的群。 */
  readonly startupStaleGroups = new Map<string, boolean>()

  // ---------- 按群保存的玩家状态（节流落库） ----------

  readonly groupLastStates = new Map<string, Map<string, PlayerSnapshot>>()
  readonly groupLastQuitTimes = new Map<string, Map<string, Map<string, number>>>()
  /** 每群最近玩过的 8 个 gameid，用于提前取封面。 */
  readonly groupRecentGames = new Map<string, string[]>()

  // ---------- 会话 ----------

  readonly sessions = new Map<string, PlayingSession>()
  /** 开局时记下的展示信息；键同 sessions。 */
  readonly sessionMeta = new Map<string, SessionMeta>()

  // ---------- 在线状态（按 SteamID 全局，变化即落库） ----------

  readonly presenceOnlineSince = new Map<string, number>()
  readonly presencePendingOffline = new Map<string, PendingOffline>()
  readonly presenceSettledOfflineAt = new Map<string, number>()

  // ---------- 通知队列与去重（只在内存里） ----------

  /** groupId → 待发通知（原 _pending_end_notifications）。flush 时整个表被取走，再换上空表。 */
  pendingNotifications = new Map<string, NotificationItem[]>()
  /**
   * 正在发送中的一批，按 groupId 分组（原 _active_notification_flush）。
   * flush 期间它与“被取走的待发队列”是同一个对象：某组处理完就从中移除，供入队裁剪时计数。
   */
  activeNotificationFlush = new Map<string, NotificationItem[]>()
  /** 去重键 → 发送成功时刻（Unix 秒），600 秒窗口。 */
  readonly sentNotificationEvents = new Map<string, number>()
  readonly inflightNotificationEvents = new Set<string>()
  /** targetKey → 退避状态。 */
  readonly notificationCooldowns = new Map<string, NotificationCooldown>()

  // ---------- 节流落库 ----------

  /** 自上次落盘以来有状态变化。 */
  dataDirty = false
  /** 上次落盘的时刻（Unix 秒）。 */
  lastSaveTime = 0

  // ---------- 便捷访问（对应 Python 的 setdefault / get） ----------

  /** 是否监控该群：缺省为开启。 */
  isMonitorEnabled(groupId: string): boolean {
    return this.groupMonitorEnabled.get(groupId) ?? true
  }

  /** 取某群的 SteamID 列表；没有则为空数组（不写入）。 */
  steamIdsOf(groupId: string): string[] {
    return this.groupSteamIds.get(groupId) ?? []
  }

  /** `steam_ids.setdefault(group_id, [])`：没有就建一个空列表并登记。 */
  ensureSteamIds(groupId: string): string[] {
    let list = this.groupSteamIds.get(groupId)
    if (!list) {
      list = []
      this.groupSteamIds.set(groupId, list)
    }
    return list
  }

  /** `group_last_states.setdefault(group_id, {})`。 */
  ensureLastStates(groupId: string): Map<string, PlayerSnapshot> {
    let states = this.groupLastStates.get(groupId)
    if (!states) {
      states = new Map()
      this.groupLastStates.set(groupId, states)
    }
    return states
  }

  /** `group_last_quit_times.setdefault(group_id, {})`。 */
  ensureQuitTimes(groupId: string): Map<string, Map<string, number>> {
    let times = this.groupLastQuitTimes.get(groupId)
    if (!times) {
      times = new Map()
      this.groupLastQuitTimes.set(groupId, times)
    }
    return times
  }

  /** `group_recent_games.setdefault(group_id, [])`。 */
  ensureRecentGames(groupId: string): string[] {
    let games = this.groupRecentGames.get(groupId)
    if (!games) {
      games = []
      this.groupRecentGames.set(groupId, games)
    }
    return games
  }

  /** `next_poll_time.setdefault(group_id, {})`。 */
  ensureNextPoll(groupId: string): Map<string, number> {
    let poll = this.nextPollTime.get(groupId)
    if (!poll) {
      poll = new Map()
      this.nextPollTime.set(groupId, poll)
    }
    return poll
  }

  /** 该 SteamID 的主监控群；没有则 null。 */
  primaryGroupOf(steamId: string): string | null {
    for (const [groupId, steamIds] of this.groupSteamIds) {
      if (steamIds.includes(steamId)) return groupId
    }
    return null
  }

  /** 该 SteamID 的分发路由群列表；没有则空数组。 */
  pushTargetsOf(steamId: string): string[] {
    return this.pushGroups.get(steamId) ?? []
  }

  /** 是否有任何群把该 SteamID 列为分发路由。 */
  hasPushTarget(steamId: string): boolean {
    return this.pushGroups.has(steamId)
  }

  /** 显示名：自定义备注 > Steam 昵称 > SteamID（对应原实现 _resolve_bind_name）。 */
  displayNameOf(steamId: string, steamName?: unknown): string {
    const sid = pyStr(steamId)
    for (const info of this.bindings.values()) {
      if (info.sid === sid) {
        const nick = info.nickname ?? ''
        if (pyTruthy(nick) && nick !== '*') return nick
        break
      }
    }
    return pyTruthy(steamName) ? pyStr(steamName) : sid
  }
}
