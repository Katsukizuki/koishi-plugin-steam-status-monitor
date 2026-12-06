/**
 * 通知的路由、去重、合并发送、失败重试与目标退避。
 *
 * 对应原插件 src/application/services/notification_tracking.py 的发送部分。流程：
 *   入队（notificationQueue.ts）→ flush 时按群取出 → 为每条通知解析投递目标 →
 *   600 秒内同一事件对同一目标只发一次 → 每个目标按“每条消息最多 5 条”合并发送 →
 *   发送失败的通知回队重试，并对该目标做 30 / 60 / 120 / 240 / 300 秒的退避。
 *
 * 与原实现的差别：
 * - 图片直接以内存缓冲发送，不再落临时文件，因此也没有“延迟回收临时图”这一步；
 * - 渲染由注入的 renderImage 完成（Phase 3 接上真实的卡片渲染）。
 */
import type { Clock } from '../ports/clock.js'
import type { Logger } from '../../infrastructure/logging/logger.js'
import { formatError } from '../../infrastructure/logging/redact.js'
import { pyStr, pyTruthy } from '../../domain/pyCompat.js'
import { formatPlayDuration } from '../../domain/format/status.js'
import { inQuietHours } from '../../domain/quietHours.js'
import { isValidGroupId, sameTarget, targetKey } from '../../domain/notifyTarget.js'
import type { NotifyTarget } from '../../domain/notifyTarget.js'
import { image, text } from '../ports/messenger.js'
import type { MessageElement, Messenger } from '../ports/messenger.js'
import type { MonitorSettings } from '../state/monitorSettings.js'
import type { NotificationItem, NotificationType } from '../state/notificationItem.js'
import type { MonitorState } from '../state/monitorState.js'
import { TTL_SECONDS, enqueueNotifications, trimNotifications } from './notificationQueue.js'
import type { NotificationQueueDeps } from './notificationQueue.js'

/** 同一事件的去重窗口（秒）。 */
const DEDUPE_WINDOW_SECONDS = 600
/** 每条消息最多合并的通知数。 */
const MERGE_BATCH_SIZE = 5
/** 目标退避的各档时长（秒）；最多累计 5 次。 */
const BACKOFF_SECONDS = [30, 60, 120, 240, 300]
/** 退避截止后多久清理这条退避记录（秒）。 */
const COOLDOWN_RETENTION_SECONDS = 1800
/** “新入库”两类通知不走目标退避，由游戏库服务自己管理重试。 */
const UNMANAGED_TYPES = new Set(['owned', 'owned_batch'])

export interface NotificationPipelineOptions {
  state: MonitorState
  settings: () => MonitorSettings
  clock: Clock
  logger: Logger
  messenger: Pick<Messenger, 'send'>
  /** 渲染通知图片；返回 null 表示渲染失败或本就不该出图。 */
  renderImage: (item: NotificationItem) => Promise<Buffer | null>
}

/** 文案与“是否该出图”只用到通知的一部分键，所以参数比 NotificationItem 宽松。 */
export type NotificationShape = { type: NotificationType; [key: string]: unknown }

/** 把一条通知格式化成消息里的一行文本（带结尾换行）。 */
export function notificationLine(item: NotificationShape): string {
  const name = pyStr(item.name)
  switch (item.type) {
    case 'start':
      return `🟢【${name}】开始游玩 ${pyStr(item.game)}\n`
    case 'owned':
      return `📚【${name}】新入库 ${pyStr(item.game)}（当前共 ${pyTruthy(item.ownedCount) ? pyStr(item.ownedCount) : '0'} 款）\n`
    case 'owned_batch': {
      const items = pyTruthy(item.items) ? (item.items as unknown[]) : []
      const count = pyTruthy(item.addedCount) ? pyStr(item.addedCount) : String(items.length)
      const page = pyTruthy(item.page) ? Number(item.page) : 1
      const pages = pyTruthy(item.pages) ? Number(item.pages) : 1
      let line = `📚【${name}】新入库 ${count} 款（当前共 ${pyTruthy(item.ownedCount) ? pyStr(item.ownedCount) : '0'} 款）\n`
      if (page === 1) line += `第 ${page}/${pages} 页\n`
      return line
    }
    case 'online':
      return `🔵【${name}】已上线\n`
    case 'offline': {
      const suffix = item.onlineMinutes !== undefined && item.onlineMinutes !== null
        ? `（本次在线 ${formatPlayDuration(Number(item.onlineMinutes))}）`
        : ''
      return `🌑【${name}】已离线${suffix}\n`
    }
    default:
      return `👋 ${name} 不玩 ${pyStr(item.game)}，游玩时间 ${pyStr(item.durationStr)}\n`
  }
}

/** 该通知是否“本就不该出图”：详细模式里超出单轮卡片上限的新入库条目会被显式标记 render=false。 */
export function isIntentionallyUnrendered(item: NotificationShape): boolean {
  if (item.type !== 'owned' && item.type !== 'owned_batch') return false
  return !pyTruthy(item.render ?? true)
}

/** 事件键：同一目标上，同一玩家的同一事件在去重窗口内只发一次。 */
export function notificationEventKey(item: NotificationItem, target: NotifyTarget | null): string {
  let eventTime: unknown = item.startAt ?? null
  let identifier: unknown = item.gameid
  if (item.type === 'end') {
    eventTime = item.quitTime ?? null
  } else if (item.type === 'owned') {
    eventTime = item.addedAt ?? null
  } else if (item.type === 'owned_batch') {
    // 合并清单没有单一 gameid：用页码占位，避免同批多页塌缩成同一个去重键
    eventTime = item.addedAt ?? null
    identifier = `p${Math.trunc(Number(pyTruthy(item.page) ? item.page : 1))}/${Math.trunc(Number(pyTruthy(item.pages) ? item.pages : 1))}`
  } else if (eventTime === null) {
    // 上线 / 下线通知用检测时刻作键，600 秒窗口内不同次的转换不被误去重
    eventTime = item.eventTime ?? null
  }
  const time = eventTime === null || eventTime === undefined ? null : Math.trunc(Number(eventTime))
  return JSON.stringify([target ? targetKey(target) : 'None', pyStr(item.sid), pyStr(identifier), pyStr(item.type), time])
}

export class NotificationPipeline {
  private readonly state: MonitorState
  private readonly settings: () => MonitorSettings
  private readonly clock: Clock
  private readonly logger: Logger
  private readonly messenger: Pick<Messenger, 'send'>
  private readonly renderImage: (item: NotificationItem) => Promise<Buffer | null>
  private readonly queueDeps: NotificationQueueDeps
  private flushing: Promise<void> | null = null

  constructor(options: NotificationPipelineOptions) {
    this.state = options.state
    this.settings = options.settings
    this.clock = options.clock
    this.logger = options.logger
    this.messenger = options.messenger
    this.renderImage = options.renderImage
    this.queueDeps = {
      state: this.state,
      clock: this.clock,
      logger: this.logger,
      resolveTargets: (groupId, sid) => this.getNotifyTargets(groupId, sid),
      eventKey: (item, target) => notificationEventKey(item, target),
    }
  }

  /**
   * 该玩家在该群事件下的投递目标：本群 + 该玩家的全部分发路由群。
   * 群监控关闭的群不投递；没有可用投递目标的群也不投递。
   */
  getNotifyTargets(groupId: string, sid: string): NotifyTarget[] {
    const state = this.state
    const normalizedGroupId = pyStr(groupId)
    const normalizedSid = pyStr(sid)
    const sessions: NotifyTarget[] = []
    const enabled = (gid: string): boolean => state.isMonitorEnabled(gid)

    const primary = state.notifyTargets.get(normalizedGroupId)
    if (primary && enabled(normalizedGroupId)) sessions.push(primary)

    const pushTargets = this.pushTargetsOf(normalizedSid)
    for (const pushGid of pushTargets) {
      const normalizedPushGid = pyStr(pushGid)
      const pushSession = state.notifyTargets.get(normalizedPushGid)
      if (pushSession && !sessions.some((session) => sameTarget(session, pushSession)) && enabled(normalizedPushGid)) {
        sessions.push(pushSession)
      }
    }
    return sessions.filter((session) => isSendable(session))
  }

  /** `push_groups.get(sid)`：键不是字符串时按 str() 归一后再找一次（原实现的兼容分支）。 */
  private pushTargetsOf(sid: string): string[] {
    const direct = this.state.pushGroups.get(sid)
    if (direct !== undefined) return direct
    for (const [rawSid, targets] of this.state.pushGroups) {
      if (pyStr(rawSid) === sid) return targets
    }
    return []
  }

  /** 入队；返回被裁剪掉（过期 / 超限）的条数。 */
  enqueue(groupId: string, items: readonly NotificationItem[]): number {
    return enqueueNotifications(this.queueDeps, groupId, items)
  }

  /** 裁剪队列，返回被丢弃的条数。 */
  trim(now?: number): number {
    return trimNotifications(this.queueDeps, now)
  }

  /** 是否应当发送：命中 600 秒去重窗口或正在发送中则否；否则登记为“发送中”。 */
  private shouldSendNotification(item: NotificationItem, target: NotifyTarget): boolean {
    const now = this.clock.nowSeconds()
    for (const [key, sentAt] of [...this.state.sentNotificationEvents]) {
      if (now - sentAt >= DEDUPE_WINDOW_SECONDS) this.state.sentNotificationEvents.delete(key)
    }
    const key = notificationEventKey(item, target)
    if (this.state.sentNotificationEvents.has(key) || this.state.inflightNotificationEvents.has(key)) return false
    this.state.inflightNotificationEvents.add(key)
    return true
  }

  /** 一次发送尝试结束：成功则记入去重表；无论成败都解除“发送中”标记。 */
  private finishNotification(item: NotificationItem, target: NotifyTarget | null, success: boolean): void {
    const key = notificationEventKey(item, target)
    this.state.inflightNotificationEvents.delete(key)
    if (success) this.state.sentNotificationEvents.set(key, this.clock.nowSeconds())
  }

  /** 发送一群的一批通知，返回需要回队重试的通知。 */
  async sendMergedNotification(groupId: string, notifications: readonly NotificationItem[]): Promise<NotificationItem[]> {
    if (notifications.length === 0) return []
    if (inQuietHours(this.settings().notifyQuietHours, this.clock.nowDate())) {
      // 静默时段：只跳过播报，不打断轮询 / 记账；返回空失败列表等于“已消费”，不会在静默结束后补发。
      this.logger.info(`静默时段跳过播报 (group_id=${pyStr(groupId)}, 共 ${notifications.length} 条)`)
      return []
    }

    // 按目标分组；已锁定目标的通知只发往那个目标
    const perTarget = new Map<string, { target: NotifyTarget; items: NotificationItem[] }>()
    for (const item of notifications) {
      let targets = this.getNotifyTargets(groupId, pyStr(item.sid))
      if ('_target_session' in item) targets = targets.filter((target) => sameTarget(target, item._target_session))
      for (const target of targets) {
        if (!this.shouldSendNotification(item, target)) continue
        const key = targetKey(target)
        let group = perTarget.get(key)
        if (!group) {
          group = { target, items: [] }
          perTarget.set(key, group)
        }
        group.items.push(item)
      }
    }
    if (perTarget.size === 0) return []

    // 同一条通知发往多个目标时共享同一次渲染
    const images = new Map<NotificationItem, Promise<Buffer | null>>()
    const imageTask = (item: NotificationItem): Promise<Buffer | null> => {
      let task = images.get(item)
      if (!task) {
        task = this.renderImage(item).catch(() => null)
        images.set(item, task)
      }
      return task
    }

    const nowMono = this.clock.monotonicMs() / 1000
    for (const [key, cooldown] of [...this.state.notificationCooldowns]) {
      if (nowMono - cooldown.deadline > COOLDOWN_RETENTION_SECONDS) this.state.notificationCooldowns.delete(key)
    }

    const tasks = [...perTarget.values()].map((group) => this.sendBatches(groupId, group.target, group.items, imageTask))
    const results = await Promise.all(tasks)
    return results.flat()
  }

  /** 把发往同一目标的通知按每 5 条一组依次发送；返回失败待重试的列表。 */
  private async sendBatches(
    groupId: string,
    target: NotifyTarget,
    matched: readonly NotificationItem[],
    imageTask: (item: NotificationItem) => Promise<Buffer | null>,
  ): Promise<NotificationItem[]> {
    const state = this.state
    const targetId = targetKey(target)
    const lockTo = (item: NotificationItem): NotificationItem => ({ ...item, _target_session: target })
    let failed: NotificationItem[] = []
    // “新入库”两类不走目标退避；其余任一存在即视为受管
    const managed = matched.some((item) => !UNMANAGED_TYPES.has(item.type))
    try {
      const cooldown = state.notificationCooldowns.get(targetId)
      if (managed && cooldown && this.clock.monotonicMs() / 1000 < cooldown.deadline) {
        return matched.map(lockTo)
      }
      for (let offset = 0; offset < matched.length; offset += MERGE_BATCH_SIZE) {
        const batch = matched.slice(offset, offset + MERGE_BATCH_SIZE).filter(
          (item) => this.clock.nowSeconds() - (item._enqueued_at ?? this.clock.nowSeconds()) < TTL_SECONDS,
        )
        const result = await this.sendOne(groupId, target, batch, imageTask)
        if (result.length) {
          const attempts = Math.min((state.notificationCooldowns.get(targetId)?.attempts ?? 0) + 1, 5)
          const delay = Math.min(30 * 2 ** (attempts - 1), BACKOFF_SECONDS[BACKOFF_SECONDS.length - 1]!)
          if (managed) {
            state.notificationCooldowns.set(targetId, { attempts, deadline: this.clock.monotonicMs() / 1000 + delay })
            this.logger.error(
              `通知目标退避 (session=${targetId}, delay=${delay}, pending=${matched.length - offset})`,
            )
          }
          failed = [...result, ...matched.slice(offset + MERGE_BATCH_SIZE)]
          break
        }
        if (batch.length && managed) state.notificationCooldowns.delete(targetId)
      }
    } catch (error) {
      this.logger.error(`推送通知异常 (group_id=${pyStr(groupId)}, session=${targetId}): ${formatError(error)}`)
      if (managed) {
        const attempts = Math.min((state.notificationCooldowns.get(targetId)?.attempts ?? 0) + 1, 5)
        state.notificationCooldowns.set(targetId, { attempts, deadline: this.clock.monotonicMs() / 1000 + Math.min(30 * 2 ** (attempts - 1), 300) })
      }
      failed = matched.filter((item) => !state.sentNotificationEvents.has(notificationEventKey(item, target)))
    } finally {
      for (const item of matched) this.finishNotification(item, target, false)
    }
    return failed.map(lockTo)
  }

  /** 发送一批（最多 5 条）到单个目标，返回需要回队重试的通知。 */
  private async sendOne(
    groupId: string,
    target: NotifyTarget,
    batch: readonly NotificationItem[],
    imageTask: (item: NotificationItem) => Promise<Buffer | null>,
  ): Promise<NotificationItem[]> {
    const settings = this.settings()
    const elements: MessageElement[] = []
    const included: NotificationItem[] = []
    const retry: NotificationItem[] = []
    for (const item of batch) {
      let imageBuffer: Buffer | null = null
      if (settings.notifySendImage) imageBuffer = await imageTask(item)
      const before = elements.length
      if (settings.notifySendText) elements.push(text(notificationLine(item)))
      if (imageBuffer) elements.push(image(imageBuffer))
      if (elements.length > before) {
        included.push(item)
      } else if (settings.notifySendImage && !isIntentionallyUnrendered(item)) {
        // 开了图片却没有图：渲染失败，回队重试，而不是当作“无内容”丢弃
        retry.push(item)
      } else {
        this.finishNotification(item, target, true)
      }
    }
    if (elements.length === 0) return retry
    try {
      await this.messenger.send(target, elements)
    } catch (error) {
      for (const item of batch) this.finishNotification(item, target, false)
      this.logger.error(
        `推送合并通知失败 (group_id=${pyStr(groupId)}, session=${targetKey(target)}): ${formatError(error)}`,
      )
      return [...batch]
    }
    for (const item of included) this.finishNotification(item, target, true)
    return retry
  }

  /**
   * 把待发队列整体取出并发送，失败的回队。静默时段里的通知在此被消费、不补发。
   * 同一时刻只会有一次 flush：后到的调用排在前一次结束后再执行。
   */
  async flushPendingEndNotifications(): Promise<void> {
    const previous = this.flushing ?? Promise.resolve()
    const current = previous.then(() => this.runFlush(), () => this.runFlush())
    this.flushing = current.then(
      () => undefined,
      () => undefined,
    )
    await current
  }

  private async runFlush(): Promise<void> {
    this.trim()
    const state = this.state
    if (state.pendingNotifications.size === 0) return
    const pending = state.pendingNotifications
    state.pendingNotifications = new Map()
    state.activeNotificationFlush = pending
    const groups = [...pending]
    try {
      for (let index = 0; index < groups.length; index++) {
        const [groupId, notifications] = groups[index]!
        // 监控已关闭的群：丢弃待发通知
        if (!state.isMonitorEnabled(groupId)) {
          pending.delete(groupId)
          continue
        }
        let failed: NotificationItem[]
        try {
          failed = await this.sendMergedNotification(groupId, notifications)
        } catch (error) {
          // 中途异常：把本组及之后各组里尚未发出的通知放回队列，再把异常交给调用方
          state.activeNotificationFlush = new Map()
          for (const [remainingGroup, remaining] of groups.slice(index)) {
            const unsent = remaining.filter(
              (item) => !state.sentNotificationEvents.has(notificationEventKey(item, item._target_session ?? null)),
            )
            this.enqueue(remainingGroup, unsent)
          }
          throw error
        }
        pending.delete(groupId)
        if (failed.length) this.enqueue(groupId, failed)
      }
    } finally {
      state.activeNotificationFlush = new Map()
    }
  }
}

function isSendable(target: NotifyTarget): boolean {
  return isValidGroupId(target.channelId)
}
