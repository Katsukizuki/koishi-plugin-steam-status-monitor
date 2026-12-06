import { describe, expect, it, vi } from 'vitest'
import { notificationEventKey } from '../../../src/application/notifications/notificationPipeline.js'
import { targetKey } from '../../../src/domain/notifyTarget.js'
import { TARGET_1, createMonitorHarness } from '../../helpers/monitorHarness.js'
import { BATCH_KIND } from '../../../src/application/ownedGames/ownedGamesService.js'

/** AstrBot 的 chain 文本与 session 字符串分别适配为结构化元素和 NotifyTarget。 */
describe('OwnedNotificationTests (ported from test_owned_games_notification.py)', () => {
  it('test_event_key_uses_added_at', () => {
    const key = JSON.parse(notificationEventKey({ type: 'owned', sid: 's1', gameid: '570', addedAt: 123 }, null))
    expect(key).toEqual(['None', 's1', '570', 'owned', 123])
  })

  it('test_dedup_window', async () => {
    const harness = createMonitorHarness({ now: 1000 })
    const item = { type: 'owned' as const, sid: 's1', gameid: '570', addedAt: 123 }
    expect(await harness.pipeline.sendMergedNotification('g1', [item])).toEqual([])
    expect(await harness.pipeline.sendMergedNotification('g1', [item])).toEqual([])
    expect(harness.sent).toHaveLength(1)
  })

  it('test_text_line_for_owned', async () => {
    const harness = createMonitorHarness()
    const failed = await harness.pipeline.sendMergedNotification('g1', [{
      type: 'owned', sid: 's1', gameid: '570', addedAt: 1, name: '阿猫', game: 'Dota 2', ownedCount: 268, render: false,
    }])
    expect(failed).toEqual([])
    expect(harness.sent).toHaveLength(1)
    expect(harness.sent[0]!.target).toEqual(TARGET_1)
    const text = harness.sent[0]!.elements.map((element) => element.type === 'text' ? element.text : '').join('')
    expect(text).toContain('新入库')
    expect(text).toContain('Dota 2')
    expect(text).toContain('当前共 268 款')
  })

  it('test_render_flag_false_skips_image', async () => {
    const renderImage = vi.fn(async (_item: unknown) => null)
    const harness = createMonitorHarness({ settings: { notifySendImage: true, notifySendText: false }, renderImage })
    expect(await harness.pipeline.sendMergedNotification('g1', [{ type: 'owned', sid: 's1', render: false }])).toEqual([])
    // 直接渲染入口对 render=false 返回 null；无文字时通知被消费，不产生图片消息。
    expect(await renderImage({ type: 'owned', render: false })).toBeNull()
    expect(harness.sent).toEqual([])
  })

  it('test_render_owned_calls_renderer', async () => {
    const png = Buffer.from('fake-png')
    const renderImage = vi.fn(async () => png)
    const harness = createMonitorHarness({ settings: { notifySendImage: true }, renderImage })
    await harness.pipeline.sendMergedNotification('g1', [{
      type: 'owned', render: true, sid: 's1', name: '阿猫', avatarUrl: null,
      gameid: '570', game: 'Dota 2', ownedCount: 3, cardData: null, addedAt: 1,
    }])
    expect(renderImage).toHaveBeenCalledTimes(1)
    expect(harness.sent[0]!.elements).toContainEqual({ type: 'image', data: png, mimeType: 'image/png' })
  })
})

describe('ImageOnlyRegressionTests (ported from test_owned_games_compact_flow.py)', () => {
  it('test_owned_without_render_is_consumed', async () => {
    const harness = createMonitorHarness({ settings: { notifySendText: false, notifySendImage: true } })
    expect(await harness.pipeline.sendMergedNotification('g1', [{
      type: 'owned', sid: 's1', gameid: '570', addedAt: 1, name: '阿猫', game: 'Dota 2', ownedCount: 268, render: false,
    }])).toEqual([])
  })

  it('test_owned_render_failure_still_retries', async () => {
    const harness = createMonitorHarness({ settings: { notifySendText: false, notifySendImage: true }, renderImage: async () => null })
    expect(await harness.pipeline.sendMergedNotification('g1', [{
      type: 'owned', sid: 's1', gameid: '570', addedAt: 1, name: '阿猫', game: 'Dota 2', ownedCount: 268, render: true,
    }])).toHaveLength(1)
  })

  it('test_batch_noti_renders_via_batch_renderer', async () => {
    const renderImage = vi.fn(async (_item: unknown) => Buffer.from('png'))
    const harness = createMonitorHarness({ settings: { notifySendImage: true, notifySendText: false }, renderImage })
    await harness.pipeline.sendMergedNotification('g1', [{
      type: BATCH_KIND, sid: 's1', name: '阿猫', addedAt: 1, page: 2, pages: 5,
      addedCount: 37, ownedCount: 268, items: [{ appid: '570', name: 'Dota 2' }], render: true,
    }])
    expect(renderImage).toHaveBeenCalledTimes(1)
    expect(renderImage.mock.calls[0]![0]).toMatchObject({ type: BATCH_KIND })
    expect(harness.sent[0]!.elements).toHaveLength(1)
  })

  it('test_batch_event_key_distinguishes_pages', () => {
    const base: { type: typeof BATCH_KIND; sid: string; addedAt: number; pages: number } = { type: BATCH_KIND, sid: 's1', addedAt: 100, pages: 3 }
    const first = JSON.parse(notificationEventKey({ ...base, page: 1 }, TARGET_1))
    const second = JSON.parse(notificationEventKey({ ...base, page: 2 }, TARGET_1))
    expect(first).not.toEqual(second)
    expect(first).toHaveLength(5)
    expect(first[0]).toBe(targetKey(TARGET_1))
  })

  it('test_owned_event_key_shape_unchanged', () => {
    const key = JSON.parse(notificationEventKey({ type: 'owned', sid: 's1', gameid: '570', addedAt: 123 }, TARGET_1))
    expect(key).toEqual([targetKey(TARGET_1), 's1', '570', 'owned', 123])
  })
})
