/**
 * 在线状态（presence）判定：与游戏会话状态机正交，只看 Steam 快照本身。
 *
 * `personastate` 语义：0=离线，1+=在线（忙碌/离开等均算在线）。
 * Steam 隐身用户在本 API 下表现为 personastate=0，无法与真离线区分；
 * 唯一例外是隐身状态下仍在游戏——此时 gameid 非空，视为在线。
 */
import { pyInt, pyTruthy } from '../pyCompat.js'
import { isEmptyGameId } from '../types.js'
import type { SnapshotLike } from '../types.js'

/** 下线推送的防抖确认窗口（秒）：窗口内重新上线则取消推送，窗口结束仍离线才播报。 */
export const PRESENCE_OFFLINE_DEBOUNCE_SECONDS = 180
/** 防抖窗口内该玩家的复查轮询间隔（秒）：离线玩家的自然档位是 3-30 分钟，须钳制下次轮询强制复查。 */
export const PRESENCE_RECHECK_INTERVAL_SECONDS = 60
/** 结算要求“最后一次离线观测”足够新鲜：容忍一次 60 秒复查延迟，同时阻止用旧快照误结算。 */
export const PRESENCE_SETTLE_FRESHNESS_SECONDS = 75
/** 超过该时长仍没有新鲜离线观测：静默丢弃待定，避免僵尸项长期占用。 */
export const PRESENCE_PENDING_MAX_STALE_SECONDS = 900
/** 已结算离线事件的多群基线滞后抑制窗口（秒），覆盖最大 30 分钟轮询档位。 */
export const PRESENCE_OFFLINE_SUPPRESS_SECONDS = 3600

export type PresenceKind = 'online' | 'offline'

/** 一次在线状态转换。 */
export interface PresenceEvent {
  readonly kind: PresenceKind
}

/** 快照当前是否在线：gameid 非空（含隐身挂机）或 personastate > 0。 */
export function isOnline(snapshot: SnapshotLike): boolean {
  if (!isEmptyGameId(snapshot.gameid)) return true
  return (pyInt(pyTruthy(snapshot.personastate) ? snapshot.personastate : 0) ?? 0) > 0
}

/** 快照是否携带可判定的在线状态。旧基线可能缺 personastate 字段，缺字段视为状态未知。 */
export function hasPresence(snapshot: SnapshotLike): boolean {
  return Object.prototype.hasOwnProperty.call(snapshot, 'personastate') || !isEmptyGameId(snapshot.gameid)
}

/**
 * 对比上一轮与当前快照，返回在线状态转换；无需推送时返回 null。
 *
 * - previous 为空（首次观测）或任一侧状态未知：只建基线，不产生事件。
 * - 离线→在线返回 "online"，在线→离线返回 "offline"。
 */
export function presenceTransition(
  previous: SnapshotLike | null | undefined,
  current: SnapshotLike,
): PresenceEvent | null {
  if (!previous || !hasPresence(previous) || !hasPresence(current)) return null
  const wasOnline = isOnline(previous)
  const currentlyOnline = isOnline(current)
  if (wasOnline === currentlyOnline) return null
  return { kind: currentlyOnline ? 'online' : 'offline' }
}
