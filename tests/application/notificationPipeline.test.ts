import { describe, expect, it, vi } from 'vitest'
import type { NotificationItem } from '../../src/application/state/notificationItem.js'
import { targetKey } from '../../src/domain/notifyTarget.js'
import type { NotifyTarget } from '../../src/domain/notifyTarget.js'
import {
  DEFAULT_MONITOR_SETTINGS,
  TARGET_1,
  TARGET_2,
  createMonitorHarness,
  sentText,
  type MonitorHarness,
} from '../helpers/monitorHarness.js'
import {
  isIntentionallyUnrendered,
  notificationEventKey,
  notificationLine,
} from '../../src/application/notifications/notificationPipeline.js'

/** 对应原测试的 notifications(count)：start_time 各不相同的开局通知。 */
const notifications = (count: number): NotificationItem[] =>
  Array.from({ length: count }, (_, startAt) => ({
    type: 'start' as const,
    name: 'player',
    game: 'game',
    sid: 'sid',
    gameid: '1',
    startAt,
  }))
const startTimes = (items: readonly NotificationItem[]) => items.map((item) => item.startAt)
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => from + index)

/** 单调时钟可调的夹具（退避用的是单调时钟）。 */
function createClockHarness(options: Parameters<typeof createMonitorHarness>[0] = {}) {
  const harness = createMonitorHarness(options)
  let mono = 100
  harness.clock.monotonicMs = () => mono * 1000
  return { ...harness, setMono: (seconds: number) => void (mono = seconds) }
}

describe('notificationEventKey / dedupe (ported from test_notification_deduplication.py)', () => {
  it('test_same_event_to_same_session_is_sent_once', async () => {
    const harness = createMonitorHarness({ now: 2000 })
    const item = { type: 'start' as const, sid: 'steam-id', gameid: '730', startAt: 1000 }

    const first = await harness.pipeline.sendMergedNotification('g1', [item])
    const second = await harness.pipeline.sendMergedNotification('g1', [item])

    expect(first).toEqual([])
    expect(second).toEqual([])
    expect(harness.sent).toHaveLength(1)
  })

  it('test_same_event_to_different_sessions_is_not_suppressed', async () => {
    const harness = createMonitorHarness({ now: 2000 })
    const item = { type: 'start' as const, sid: 'steam-id', gameid: '730', startAt: 1000 }
    const other: NotifyTarget = { platform: 'test', selfId: 'bot', channelId: '999', guildId: null }
    harness.state.pushGroups.set('steam-id', ['g2'])
    harness.state.notifyTargets.set('g2', other)

    await harness.pipeline.sendMergedNotification('g1', [item])
    await harness.pipeline.sendMergedNotification('g1', [item])

    // 同一事件对两个目标各发一次；第二个目标不会被第一个目标的去重记录压掉
    expect(harness.sent.map((message) => message.target)).toEqual([TARGET_1, other])
  })

  it('test_different_start_times_are_distinct_events', async () => {
    const harness = createMonitorHarness({ now: 2000 })
    const item = { type: 'start' as const, sid: 'steam-id', gameid: '730', startAt: 1000 }

    await harness.pipeline.sendMergedNotification('g1', [item])
    await harness.pipeline.sendMergedNotification('g1', [{ ...item, startAt: 1001 }])

    expect(harness.sent).toHaveLength(2)
  })

  it('builds the key from target, player, event identity, type and time', () => {
    expect(JSON.parse(notificationEventKey({ type: 'start', sid: 's1', gameid: '730', startAt: 1000 }, TARGET_1))).toEqual([
      targetKey(TARGET_1),
      's1',
      '730',
      'start',
      1000,
    ])
    expect(JSON.parse(notificationEventKey({ type: 'end', sid: 's1', gameid: '730', quitTime: 1600.9 }, TARGET_1))[4]).toBe(1600)
    expect(JSON.parse(notificationEventKey({ type: 'owned', sid: 's1', gameid: '730', addedAt: 5 }, null))[0]).toBe('None')
    // 合并清单用页码占位，避免同批多页塌缩成同一个键
    const batch = { type: 'owned_batch' as const, sid: 's1', addedAt: 5, page: 2, pages: 3 }
    expect(JSON.parse(notificationEventKey(batch, TARGET_1))[2]).toBe('p2/3')
    expect(JSON.parse(notificationEventKey({ type: 'offline', sid: 's1', eventTime: 1700 }, TARGET_1))[4]).toBe(1700)
    expect(JSON.parse(notificationEventKey({ type: 'offline', sid: 's1' }, TARGET_1))[4]).toBeNull()
  })
})

describe('getNotifyTargets (ported from test_notification_routing.py)', () => {
  const target = (channelId: string): NotifyTarget => ({ platform: '3640631607', selfId: 'bot', channelId, guildId: null })
  const channels = (harness: MonitorHarness, groupId: string, sid: string) =>
    harness.pipeline.getNotifyTargets(groupId, sid).map((item) => item.channelId)

  it('test_cross_linked_primary_groups_receive_notification_once_each', () => {
    const harness = createMonitorHarness()
    const sid = 'test-steam-id'
    harness.state.notifyTargets.set('111', target('111'))
    harness.state.notifyTargets.set('222', target('222'))
    harness.state.groupSteamIds.clear()
    harness.state.groupSteamIds.set('111', [sid])
    harness.state.groupSteamIds.set('222', [sid])
    harness.state.pushGroups.set(sid, ['111', '222'])

    expect(channels(harness, '111', sid)).toEqual(['111', '222'])
    expect(channels(harness, '222', sid)).toEqual(['222', '111'])
  })

  it('test_linked_group_without_direct_monitoring_still_receives_notification', () => {
    const harness = createMonitorHarness()
    const sid = 'test-steam-id'
    harness.state.notifyTargets.set('111', target('111'))
    harness.state.notifyTargets.set('222', target('222'))
    harness.state.groupSteamIds.clear()
    harness.state.groupSteamIds.set('111', [sid])
    harness.state.groupSteamIds.set('222', [])
    harness.state.pushGroups.set(sid, ['222'])

    expect(channels(harness, '111', sid)).toEqual(['111', '222'])
  })

  it('test_disabled_group_is_not_notified', () => {
    const harness = createMonitorHarness()
    const sid = 'test-steam-id'
    harness.state.notifyTargets.set('111', target('111'))
    harness.state.notifyTargets.set('222', target('222'))
    harness.state.groupSteamIds.clear()
    harness.state.groupSteamIds.set('111', [sid])
    harness.state.groupSteamIds.set('222', [])
    harness.state.pushGroups.set(sid, ['222'])
    harness.state.groupMonitorEnabled.set('111', false)
    harness.state.groupMonitorEnabled.set('222', true)

    expect(channels(harness, '111', sid)).toEqual(['222'])

    harness.state.groupMonitorEnabled.set('222', false)
    expect(channels(harness, '111', sid)).toEqual([])
  })

  it('test_empty_group_session_is_skipped', () => {
    const harness = createMonitorHarness()
    harness.state.notifyTargets.clear()
    harness.state.notifyTargets.set('', target(''))
    harness.state.groupSteamIds.clear()
    harness.state.groupSteamIds.set('', ['test-steam-id'])
    harness.state.pushGroups.clear()

    expect(channels(harness, '', 'test-steam-id')).toEqual([])
  })

  it('test_qq_official_openid_session_is_kept', () => {
    const harness = createMonitorHarness()
    harness.state.notifyTargets.clear()
    harness.state.notifyTargets.set('GROUP_OPENID_1', target('GROUP_OPENID_1'))
    harness.state.groupSteamIds.clear()
    harness.state.groupSteamIds.set('GROUP_OPENID_1', ['test-steam-id'])
    harness.state.pushGroups.clear()

    expect(channels(harness, 'GROUP_OPENID_1', 'test-steam-id')).toEqual(['GROUP_OPENID_1'])
  })

  it('test_qq_official_push_group_receives_notification', () => {
    const harness = createMonitorHarness()
    harness.state.notifyTargets.clear()
    harness.state.notifyTargets.set('GROUP_OPENID_1', target('GROUP_OPENID_1'))
    harness.state.notifyTargets.set('GROUP_OPENID_2', target('GROUP_OPENID_2'))
    harness.state.groupSteamIds.clear()
    harness.state.groupSteamIds.set('GROUP_OPENID_1', ['test-steam-id'])
    harness.state.groupSteamIds.set('GROUP_OPENID_2', [])
    harness.state.pushGroups.set('test-steam-id', ['GROUP_OPENID_2'])

    expect(channels(harness, 'GROUP_OPENID_1', 'test-steam-id')).toEqual(['GROUP_OPENID_1', 'GROUP_OPENID_2'])
  })

  it('test_push_group_without_notify_session_is_skipped', () => {
    const harness = createMonitorHarness()
    harness.state.notifyTargets.clear()
    harness.state.notifyTargets.set('GROUP_OPENID_1', target('GROUP_OPENID_1'))
    harness.state.groupSteamIds.clear()
    harness.state.groupSteamIds.set('GROUP_OPENID_1', ['test-steam-id'])
    harness.state.pushGroups.set('test-steam-id', ['GROUP_OPENID_2'])

    expect(channels(harness, 'GROUP_OPENID_1', 'test-steam-id')).toEqual(['GROUP_OPENID_1'])
  })
})

describe('NotificationPipeline recovery (ported from test_notification_recovery.py)', () => {
  it('test_large_backlog_is_batched', async () => {
    const harness = createClockHarness()

    const failed = await harness.pipeline.sendMergedNotification('g1', notifications(243))

    expect(failed).toEqual([])
    expect(harness.sent).toHaveLength(49)
    expect(harness.sent.every((message) => message.elements.length <= 5)).toBe(true)
  })

  it('test_only_failed_and_unsent_batches_retry', async () => {
    let calls = 0
    const harness = createClockHarness({
      send: async (target, elements) => {
        calls += 1
        harness.sent.push({ target, elements })
        if (calls === 2) throw new Error('offline')
      },
    })

    const failed = await harness.pipeline.sendMergedNotification('g1', notifications(12))

    expect(calls).toBe(2)
    expect(startTimes(failed)).toEqual(range(5, 12))
    expect(harness.state.inflightNotificationEvents.size).toBe(0)
    // 失败的目标进入退避：第 1 次，30 秒
    expect(harness.state.notificationCooldowns.get(targetKey(TARGET_1))).toEqual({ attempts: 1, deadline: 130 })
    expect(failed.every((item) => item._target_session === TARGET_1 || item._target_session?.channelId === '123')).toBe(true)
  })

  it('test_partial_render_failure_is_not_acknowledged', async () => {
    const rendered: number[] = []
    const harness = createClockHarness({
      settings: { notifySendImage: true, notifySendText: false },
      renderImage: async (item) => {
        rendered.push(item.startAt as number)
        return item.startAt === 1 ? null : Buffer.from([0x89, 0x50, 0x4e, 0x47])
      },
    })

    const failed = await harness.pipeline.sendMergedNotification('g1', notifications(12))

    expect(startTimes(failed)).toEqual([1, ...range(5, 12)])
    expect(rendered).toEqual(range(0, 5))
    expect(harness.sent[0]!.elements).toHaveLength(4)
  })

  it('test_target_results_are_independent', async () => {
    const delivered: NotifyTarget[] = []
    const harness = createClockHarness({
      send: async (target, elements) => {
        if (target.channelId === '456') throw new Error('offline')
        delivered.push(target)
        harness.sent.push({ target, elements })
      },
    })
    harness.state.pushGroups.set('sid', ['g2'])
    harness.state.notifyTargets.set('g2', TARGET_2)

    const failed = await harness.pipeline.sendMergedNotification('g1', notifications(7))

    expect(failed).toHaveLength(7)
    expect(failed.every((item) => item._target_session?.channelId === '456')).toBe(true)
    expect(delivered).toEqual([TARGET_1, TARGET_1])
  })

  it('test_multi_target_renders_event_once', async () => {
    // 同一事件发往主群 + 联动群：并发发送时只渲染一张图
    const rendered: number[] = []
    const harness = createClockHarness({
      settings: { notifySendImage: true, notifySendText: false },
      renderImage: async (item) => {
        rendered.push(item.startAt as number)
        await new Promise<void>((resolve) => setImmediate(resolve))
        return Buffer.from([0x89, 0x50, 0x4e, 0x47])
      },
    })
    harness.state.pushGroups.set('sid', ['g2'])
    harness.state.notifyTargets.set('g2', TARGET_2)

    const failed = await harness.pipeline.sendMergedNotification('g1', notifications(3))

    expect(failed).toEqual([])
    expect(rendered).toEqual([0, 1, 2])
    expect(harness.sent).toHaveLength(2)
  })

  it('test_cooldown_blocks_new_events_and_rendering', async () => {
    const rendered: NotificationItem[] = []
    const calls: NotifyTarget[] = []
    const harness = createClockHarness({
      settings: { notifySendImage: true, notifySendText: false },
      renderImage: async (item) => {
        rendered.push(item)
        return Buffer.from([0x89, 0x50, 0x4e, 0x47])
      },
      send: async (target) => {
        calls.push(target)
        throw new Error('offline')
      },
    })

    const failed = await harness.pipeline.sendMergedNotification('g1', notifications(1))
    harness.setMono(129)
    // 退避期内：新事件与回队的事件一起被推迟，既不渲染也不发送
    const deferred = await harness.pipeline.sendMergedNotification('g1', [...failed, ...notifications(2).slice(1)])
    expect(deferred).toHaveLength(2)
    expect(calls).toHaveLength(1)
    expect(rendered).toHaveLength(1)

    // 退避到期：再次尝试，仍失败 → 第 2 次，60 秒
    harness.setMono(130)
    await harness.pipeline.sendMergedNotification('g1', deferred)
    expect(harness.state.notificationCooldowns.get(targetKey(TARGET_1))).toEqual({ attempts: 2, deadline: 190 })
  })

  it('test_ttl_survives_requeue', async () => {
    const harness = createClockHarness({ now: 100 })
    harness.pipeline.enqueue('g1', notifications(1))
    const item = harness.queued('g1')[0]!

    harness.setNow(1899)
    harness.pipeline.enqueue('g1', [item])
    expect(harness.queued('g1')[0]!._enqueued_at).toBe(100)

    harness.pipeline.trim(1900)
    expect(harness.state.pendingNotifications.size).toBe(0)
  })

  it('test_capacity_keeps_newest_and_includes_active', async () => {
    const harness = createClockHarness({ now: 100 })
    for (const item of notifications(120)) harness.pipeline.enqueue('g1', [item])

    const kept = harness.queued('g1')
    expect(kept).toHaveLength(100)
    expect(startTimes(kept)).toEqual(range(20, 120))

    // 正在发送的 100 条同样占用该目标的名额
    harness.state.activeNotificationFlush = harness.state.pendingNotifications
    harness.state.pendingNotifications = new Map()
    harness.setNow(101)
    harness.pipeline.enqueue('g1', notifications(1))
    expect(harness.state.pendingNotifications.size).toBe(0)
  })

  it('test_global_limit', async () => {
    const harness = createClockHarness()
    for (let index = 0; index < 11; index++) {
      const group = String(index)
      harness.state.notifyTargets.set(group, {
        platform: 'test',
        selfId: 'bot',
        channelId: String(1000 + index),
        guildId: null,
      })
      harness.pipeline.enqueue(group, notifications(100))
    }

    const total = [...harness.state.pendingNotifications.values()].reduce((sum, items) => sum + items.length, 0)
    expect(total).toBe(1000)
  })

  it('test_quiet_hours_consume_pending_without_sending', async () => {
    // 用本地时间 15:00 的时钟，保证一定落在 09:00–21:00 的静默时段里
    const afternoon = new Date(2026, 0, 1, 15, 0)
    const harness = createClockHarness({ settings: { notifyQuietHours: '9,21' }, now: afternoon.getTime() / 1000 })
    harness.state.pendingNotifications = new Map()
    harness.pipeline.enqueue('g1', notifications(3))

    await harness.pipeline.flushPendingEndNotifications()

    expect(harness.state.pendingNotifications.size).toBe(0)
    expect(harness.sent).toEqual([])
  })

  it('test_owned_retries_remain_under_owned_service_control', async () => {
    const harness = createClockHarness()
    harness.state.notificationCooldowns.set(targetKey(TARGET_1), { attempts: 1, deadline: Number.POSITIVE_INFINITY })
    const item: NotificationItem = { type: 'owned', sid: 'sid', gameid: '1', name: 'p', game: 'g', addedAt: 1 }

    const failed = await harness.pipeline.sendMergedNotification('g1', [item])

    expect(failed).toEqual([])
    expect(harness.sent).toHaveLength(1)
    expect(harness.state.notificationCooldowns.has(targetKey(TARGET_1))).toBe(true)
  })

  it('test_success_resets_cooldown', async () => {
    const harness = createClockHarness()
    harness.state.notificationCooldowns.set(targetKey(TARGET_1), { attempts: 3, deadline: 0 })

    await harness.pipeline.sendMergedNotification('g1', notifications(1))

    expect(harness.state.notificationCooldowns.has(targetKey(TARGET_1))).toBe(false)
  })
})

describe('NotificationPipeline flush', () => {
  /**
   * JS 无法取消已经在执行的 promise，所以原测试里“发送中途被取消”的两个用例
   * （test_cancel_restores_all_groups_and_releases_inflight、test_cancel_after_success_does_not_restore_successful_batch）
   * 改为等价场景：flush 在某组处理到一半时抛出异常。
   */
  it('restores the unsent notifications of the interrupted and remaining groups, but not the batches already sent', async () => {
    const harness = createClockHarness()
    harness.state.notifyTargets.set('g2', TARGET_2)
    const original = harness.pipeline.sendMergedNotification.bind(harness.pipeline)
    const spy = vi.spyOn(harness.pipeline, 'sendMergedNotification')
    spy.mockImplementation(async (groupId, items) => {
      if (groupId !== 'g1') return original(groupId, items)
      // g1 的第一批（5 条）发送成功后被中断，其余 2 条没有发出
      await original(groupId, items.slice(0, 5))
      throw new Error('interrupted')
    })
    harness.pipeline.enqueue('g1', notifications(7))
    harness.pipeline.enqueue('g2', notifications(2))

    await expect(harness.pipeline.flushPendingEndNotifications()).rejects.toThrow('interrupted')

    expect(startTimes(harness.queued('g1'))).toEqual(range(5, 7))
    expect(startTimes(harness.queued('g2'))).toEqual(range(0, 2))
    expect(harness.state.inflightNotificationEvents.size).toBe(0)
    expect(harness.state.activeNotificationFlush.size).toBe(0)
    expect(harness.sent.map((message) => message.target)).toEqual([TARGET_1])
  })

  it('requeues what a target failed to receive and drops groups whose monitor is off', async () => {
    const failing = createClockHarness({
      send: async () => {
        throw new Error('offline')
      },
    })
    failing.pipeline.enqueue('g1', notifications(2))
    await failing.pipeline.flushPendingEndNotifications()
    expect(startTimes(failing.queued('g1'))).toEqual([0, 1])
    expect(failing.queued('g1').every((item) => item._target_session?.channelId === '123')).toBe(true)

    const off = createClockHarness()
    off.state.groupMonitorEnabled.set('g1', false)
    off.pipeline.enqueue('g1', notifications(2))
    await off.pipeline.flushPendingEndNotifications()
    expect(off.state.pendingNotifications.size).toBe(0)
    expect(off.sent).toEqual([])
  })

  it('does nothing when nothing is queued and serializes concurrent flushes', async () => {
    const harness = createClockHarness()
    await harness.pipeline.flushPendingEndNotifications()
    expect(harness.sent).toEqual([])

    harness.pipeline.enqueue('g1', notifications(1))
    await Promise.all([harness.pipeline.flushPendingEndNotifications(), harness.pipeline.flushPendingEndNotifications()])
    expect(harness.sent).toHaveLength(1)
  })

  it('drops a queued notification whose player has no deliverable target', async () => {
    const harness = createClockHarness()
    harness.state.notifyTargets.clear()
    harness.pipeline.enqueue('g1', notifications(3))
    expect(harness.state.pendingNotifications.size).toBe(0)
    await harness.pipeline.flushPendingEndNotifications()
    expect(harness.sent).toEqual([])
  })
})

describe('PresenceSendTests (ported from test_presence_notify.py)', () => {
  it('test_presence_lines_sent_as_merged_text', async () => {
    const harness = createClockHarness()

    const failed = await harness.pipeline.sendMergedNotification('g1', [
      { type: 'online', sid: 's1', name: '小明', eventTime: 1000, onlineMinutes: null },
      { type: 'offline', sid: 's2', name: '小红', eventTime: 1000, onlineMinutes: 133 },
    ])

    expect(failed).toEqual([])
    expect(harness.sent).toHaveLength(1)
    const texts = harness.sent[0]!.elements.map((element) => (element.type === 'text' ? element.text : ''))
    expect(texts).toContain('🔵【小明】已上线\n')
    const offlineLine = texts.find((line) => line.includes('已离线'))!
    expect(offlineLine).toContain('小红')
    expect(offlineLine).toContain('本次在线 2.2小时')
  })

  it('test_offline_without_duration_has_no_suffix', async () => {
    const harness = createClockHarness()

    await harness.pipeline.sendMergedNotification('g1', [
      { type: 'offline', sid: 's3', name: '小刚', eventTime: 1000, onlineMinutes: null },
    ])

    expect(sentText(harness)).toBe('🌑【小刚】已离线\n')
  })

  it('test_presence_event_key_distinguishes_transitions', () => {
    const first = notificationEventKey({ type: 'offline', sid: 's1', eventTime: 1000 }, TARGET_1)
    const second = notificationEventKey({ type: 'offline', sid: 's1', eventTime: 2000 }, TARGET_1)
    expect(first).not.toBe(second)
  })

  it('test_text_disabled_still_sends_presence_image', async () => {
    // 上下线通知已支持图片：文本关闭、图片开启时以纯图片形式发送
    const harness = createClockHarness({
      settings: { notifySendText: false, notifySendImage: true },
      renderImage: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    })

    const failed = await harness.pipeline.sendMergedNotification('g1', [
      { type: 'online', sid: 's1', name: '小明', eventTime: 1000, onlineMinutes: null },
    ])

    expect(failed).toEqual([])
    expect(harness.sent).toHaveLength(1)
    expect(harness.sent[0]!.elements).toEqual([{ type: 'image', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mimeType: 'image/png' }])
  })

  it('test_render_notification_image_renders_presence_card', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47])
    const rendered: NotificationItem[] = []
    const harness = createClockHarness({
      settings: { notifySendImage: true },
      renderImage: async (item) => {
        rendered.push(item)
        return png
      },
    })

    await harness.pipeline.sendMergedNotification('g1', [
      { type: 'online', sid: 's1', name: 'P', eventTime: 1000, onlineMinutes: null },
      { type: 'offline', sid: 's1', name: 'P', eventTime: 1300, onlineMinutes: 133 },
    ])

    // 每种上下线通知各触发一次卡片渲染，图片紧跟在对应文字后面
    expect(rendered.map((item) => [item.type, item.onlineMinutes])).toEqual([
      ['online', null],
      ['offline', 133],
    ])
    expect(harness.sent[0]!.elements.map((element) => element.type)).toEqual(['text', 'image', 'text', 'image'])
  })

  it('test_presence_image_failure_enters_retry_in_image_only_mode', async () => {
    // 纯图片模式（文本关闭）下渲染失败必须回队重试，而不是当作“无内容”丢弃
    const harness = createClockHarness({
      settings: { notifySendText: false, notifySendImage: true },
      renderImage: async () => null,
    })

    const failed = await harness.pipeline.sendMergedNotification('g1', [
      { type: 'online', sid: 's1', name: 'P', eventTime: 1000, onlineMinutes: null },
    ])

    expect(failed).toHaveLength(1)
    expect(failed[0]!.type).toBe('online')
    expect(harness.sent).toEqual([])
  })
})

describe('notification text lines', () => {
  it('formats every notification type the way the original does', () => {
    expect(notificationLine({ type: 'start', name: 'A', game: 'G' })).toBe('🟢【A】开始游玩 G\n')
    expect(notificationLine({ type: 'end', name: 'A', game: 'G', durationStr: '1.5小时' })).toBe('👋 A 不玩 G，游玩时间 1.5小时\n')
    expect(notificationLine({ type: 'owned', name: 'A', game: 'G', ownedCount: 12 })).toBe('📚【A】新入库 G（当前共 12 款）\n')
    expect(notificationLine({ type: 'owned', name: 'A', game: 'G' })).toBe('📚【A】新入库 G（当前共 0 款）\n')
    expect(
      notificationLine({ type: 'owned_batch', name: 'A', ownedCount: 40, addedCount: 6, page: 1, pages: 2, items: [] }),
    ).toBe('📚【A】新入库 6 款（当前共 40 款）\n第 1/2 页\n')
    expect(notificationLine({ type: 'owned_batch', name: 'A', ownedCount: 40, page: 2, pages: 2, items: [1, 2, 3] })).toBe(
      '📚【A】新入库 3 款（当前共 40 款）\n',
    )
    expect(notificationLine({ type: 'online', name: 'A' })).toBe('🔵【A】已上线\n')
    expect(notificationLine({ type: 'offline', name: 'A', onlineMinutes: 45.5 })).toBe('🌑【A】已离线（本次在线 45.5分钟）\n')
  })

  it('treats only render=false on owned notifications as intentionally unrendered', () => {
    expect(isIntentionallyUnrendered({ type: 'owned', sid: 's', render: false })).toBe(true)
    expect(isIntentionallyUnrendered({ type: 'owned_batch', sid: 's', render: false })).toBe(true)
    expect(isIntentionallyUnrendered({ type: 'owned', sid: 's' })).toBe(false)
    expect(isIntentionallyUnrendered({ type: 'start', sid: 's', render: false })).toBe(false)
  })

  it('acknowledges an unrendered owned item in image-only mode instead of retrying it', async () => {
    const harness = createClockHarness({
      settings: { notifySendText: false, notifySendImage: true },
      renderImage: async () => null,
    })

    const failed = await harness.pipeline.sendMergedNotification('g1', [
      { type: 'owned', sid: 's1', name: 'P', game: 'G', addedAt: 1, render: false },
      { type: 'owned', sid: 's1', name: 'P', game: 'H', addedAt: 2 },
    ])

    expect(failed.map((item) => item.game)).toEqual(['H'])
  })

  it('drops notifications that can produce neither text nor an image', async () => {
    const harness = createClockHarness({ settings: { notifySendText: false, notifySendImage: false } })

    const failed = await harness.pipeline.sendMergedNotification('g1', notifications(2))

    expect(failed).toEqual([])
    expect(harness.sent).toEqual([])
  })

  it('skips entries that expired while waiting in the queue', async () => {
    const harness = createClockHarness({ now: 1000 })
    const items = notifications(6)
    harness.pipeline.enqueue('g1', items)
    harness.setNow(1000 + 1801)

    const failed = await harness.pipeline.sendMergedNotification('g1', harness.queued('g1'))

    expect(failed).toEqual([])
    expect(harness.sent).toEqual([])
  })
})

describe('monitor harness defaults', () => {
  it('mirrors the original FakePlugin configuration', () => {
    expect(DEFAULT_MONITOR_SETTINGS).toMatchObject({
      enableGameStartNotify: true,
      enableGameEndNotify: true,
      enableAchievementPoll: false,
      enableNetworkFluctuationNotify: false,
      enableUserOnlineNotify: false,
      enableUserOfflineNotify: false,
      notifySendText: true,
      notifySendImage: false,
    })
  })
})
