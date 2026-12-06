/**
 * 普通状态通知的有界内存队列。
 *
 * 对应原插件 src/application/services/notification_queue.py。队列里的每一项在裁剪时都会被
 * 展开成“每个投递目标一份”的副本，并按入队时间从新到旧排序、按键去重、受两个上限约束。
 *
 * 需要的路由与去重键由 NotificationPipeline 提供；这里只依赖两个回调，避免循环引用。
 */
import type { Clock } from '../ports/clock.js'
import type { Logger } from '../../infrastructure/logging/logger.js'
import { pyStr } from '../../domain/pyCompat.js'
import { sameTarget, targetKey } from '../../domain/notifyTarget.js'
import type { NotifyTarget } from '../../domain/notifyTarget.js'
import type { NotificationItem } from '../state/notificationItem.js'
import type { MonitorState } from '../state/monitorState.js'

/** 入队超过这么久的通知不再发送。 */
export const TTL_SECONDS = 1800
/** 同一投递目标上，待发 + 正在发送的通知总数上限。 */
export const PER_SESSION_LIMIT = 100
/** 全局待发 + 正在发送的通知总数上限。 */
export const GLOBAL_LIMIT = 1000

export interface NotificationQueueDeps {
  state: MonitorState
  clock: Clock
  logger: Logger
  /** 该玩家在该群的通知应发往哪些目标（对应 _get_notify_sessions）。 */
  resolveTargets: (groupId: string, sid: string) => NotifyTarget[]
  /** 去重键（对应 _notification_event_key）。 */
  eventKey: (item: NotificationItem, target: NotifyTarget | null) => string
}

/** 目标的字典键；没有目标（尚未路由）时用固定串。 */
const targetId = (target: NotifyTarget | null | undefined): string => (target ? targetKey(target) : 'null')

/** 入队：保留首次入队时间，随后立刻裁剪。返回被丢弃（过期 + 超限）的条数。 */
export function enqueueNotifications(
  deps: NotificationQueueDeps,
  groupId: string,
  notifications: readonly NotificationItem[],
): number {
  const now = deps.clock.nowSeconds()
  const queue = deps.state.pendingNotifications
  const list = queue.get(pyStr(groupId))
  if (list) {
    for (const item of notifications) list.push({ ...item, _enqueued_at: item._enqueued_at ?? now })
  } else {
    queue.set(
      pyStr(groupId),
      notifications.map((item) => ({ ...item, _enqueued_at: item._enqueued_at ?? now })),
    )
  }
  return trimNotifications(deps, now)
}

/**
 * 裁剪队列：丢弃过期项，按“新 → 旧”排序后逐项决定去留，最后按“旧 → 新”的顺序写回各群。
 *
 * 没有任何可投递目标的通知会被直接移除，不计入丢弃数（与原实现一致）。
 */
export function trimNotifications(deps: NotificationQueueDeps, nowArg?: number): number {
  const now = nowArg ?? deps.clock.nowSeconds()
  const queue = deps.state.pendingNotifications
  const records: [string, NotificationItem][] = []
  let expired = 0
  for (const [groupId, items] of queue) {
    for (const item of items) {
      if (item._enqueued_at === undefined) item._enqueued_at = now
      if (now - item._enqueued_at >= TTL_SECONDS) {
        expired += 1
        continue
      }
      let targets = deps.resolveTargets(groupId, pyStr(item.sid))
      if ('_target_session' in item) {
        targets = targets.filter((target) => sameTarget(target, item._target_session))
      }
      for (const target of targets) records.push([groupId, { ...item, _target_session: target }])
    }
  }

  // (入队时间, 原序号) 降序：等价于 Python 的 sorted(..., reverse=True)，平局时序号大的在前
  const ordered = records
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const difference = b.entry[1]._enqueued_at! - a.entry[1]._enqueued_at!
      return difference !== 0 ? difference : b.index - a.index
    })

  const counts = new Map<string, number>()
  let activeCount = 0
  for (const items of deps.state.activeNotificationFlush.values()) {
    for (const item of items) {
      const id = targetId(item._target_session)
      counts.set(id, (counts.get(id) ?? 0) + 1)
      activeCount += 1
    }
  }

  const kept: [string, NotificationItem][] = []
  const seen = new Set<string>()
  for (const { entry } of ordered) {
    const [groupId, item] = entry
    const target = item._target_session!
    const key = deps.eventKey(item, target)
    if (seen.has(key)) continue
    const id = targetId(target)
    if ((counts.get(id) ?? 0) >= PER_SESSION_LIMIT || kept.length + activeCount >= GLOBAL_LIMIT) continue
    seen.add(key)
    counts.set(id, (counts.get(id) ?? 0) + 1)
    kept.push([groupId, item])
  }

  queue.clear()
  for (let index = kept.length - 1; index >= 0; index--) {
    const [groupId, item] = kept[index]
    const list = queue.get(groupId)
    if (list) list.push(item)
    else queue.set(groupId, [item])
  }

  const dropped = records.length - kept.length
  if (expired || dropped) {
    deps.logger.info(
      `通知队列清理: expired=${expired}, dropped=${dropped}, pending=${kept.length}, active=${activeCount}`,
    )
  }
  return expired + dropped
}
