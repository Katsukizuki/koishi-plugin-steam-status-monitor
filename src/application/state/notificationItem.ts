/**
 * 通知队列里的一条通知。
 *
 * 字段集合沿用原实现（enqueue_notifications 收到的 dict）：不同 type 用到的键不同，
 * 内部键以 `_` 开头，分别记录入队时间与上次发送失败时锁定的目标。
 * 这里不做成判别联合：原代码大量用 `n.get("x") or default` 读取可选键，保持宽松更贴近原意。
 */
import type { NotifyTarget } from '../../domain/notifyTarget.js'

export type NotificationType = 'start' | 'end' | 'online' | 'offline' | 'owned' | 'owned_batch'

export interface NotificationItem {
  type: NotificationType
  sid: string
  /** 开始 / 结束 / 新入库通知里的玩家显示名。 */
  name?: string
  game?: string
  gameid?: string
  /** 入队时间（Unix 秒）；再次入队时保留首次的时间，TTL 从首次入队算起。 */
  _enqueued_at?: number
  /**
   * 发送失败后锁定的目标：重试时只发往这个目标，不再扩散。
   * 键存在即表示“已锁定”，所以用 null 而不是删除键来表示“目标未知”。
   */
  _target_session?: NotifyTarget | null
  [key: string]: unknown
}
