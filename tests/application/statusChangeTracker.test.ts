import { describe, expect, it } from 'vitest'
import { STATUS_UNSET } from '../../src/application/monitoring/statusChangeTracker.js'
import type { MonitorSettings } from '../../src/application/state/monitorSettings.js'
import { createMonitorHarness, type MonitorHarness } from '../helpers/monitorHarness.js'
import type { PlayerSnapshot } from '../../src/domain/types.js'

/** 对应原测试的 _check：开启上下线推送、可选地写入状态基线，在指定时刻检测 s1。 */
async function check(
  harness: MonitorHarness,
  status: PlayerSnapshot | null,
  baseline: PlayerSnapshot | null,
  options: { config?: Partial<MonitorSettings>; skipPush?: boolean; now?: number } = {},
) {
  harness.settings.enableUserOnlineNotify = true
  harness.settings.enableUserOfflineNotify = true
  Object.assign(harness.settings, options.config ?? {})
  if (baseline !== null) harness.state.ensureLastStates('g1').set('s1', baseline)
  harness.setNow(options.now ?? 1700)
  return harness.check('g1', status, { skipPush: options.skipPush })
}

describe('StatusChangeTracker (ported from test_status_change_quit.py)', () => {
  it('test_switch_closes_previous_game_without_pending', async () => {
    const harness = createMonitorHarness()
    await harness.sessions.handle('g1', 's1', 'A', 1000, { playerName: 'P', currentGameName: 'GameA' })
    harness.state.ensureLastStates('g1').set('s1', { gameid: 'A', name: 'P', gameextrainfo: 'GameA' })
    harness.setNow(1600)

    await harness.check('g1', { gameid: 'B', name: 'P', gameextrainfo: 'GameB' })

    expect(harness.playtime).toEqual([['s1', 'A', 'GameA', 10]])
    expect(harness.sessions.get('g1', 's1')!.gameid).toBe('B')
  })

  it('test_exit_enters_confirming_exit_without_delayed_task', async () => {
    const harness = createMonitorHarness()
    await harness.sessions.handle('g1', 's1', 'A', 1000, { playerName: 'P', currentGameName: 'GameA' })
    harness.state.ensureLastStates('g1').set('s1', { gameid: 'A', name: 'P', gameextrainfo: 'GameA' })
    harness.setNow(1100)

    await harness.check('g1', { gameid: null, name: 'P' })

    expect(harness.playtime).toEqual([])
    expect(harness.sessions.get('g1', 's1')!.state).toBe('confirming_exit')
  })

  it('test_batch_miss_does_not_refetch_player_status', async () => {
    const harness = createMonitorHarness({ now: 1100 })

    const message = await harness.check('g1', null)

    // 状态变更检测根本没有“单个查询”的依赖可调用：批量结果缺失就是获取失败
    expect(message).toContain('s1: 获取失败')
    expect(harness.state.ensureLastStates('g1').has('s1')).toBe(false)
    expect(harness.queuedGroups()).toEqual([])
  })

  it('test_missing_override_does_not_fetch_player_status', async () => {
    const harness = createMonitorHarness({ now: 1100 })

    const message = await harness.check('g1', STATUS_UNSET)

    expect(message).toContain('s1: 获取失败')
    expect(harness.state.ensureLastStates('g1').has('s1')).toBe(false)
  })
})

describe('StatusChangeTracker beyond the ported tests', () => {
  it('returns one formatted log line per player and records the poll schedule', async () => {
    const harness = createMonitorHarness({ now: 1700 })

    const playing = await harness.check('g1', { gameid: '730', name: 'P', personastate: 1, gameextrainfo: 'CS2' })

    expect(playing).toBe('🟢【P】正在玩 CS2（1分钟轮询）')
    expect(harness.state.ensureNextPoll('g1').get('s1')).toBe(1740)

    harness.setNow(5000)
    const offline = await harness.check('g1', { gameid: null, name: 'P', personastate: 0, lastlogoff: 1700 })
    // 55 分钟前下线 → 5 分钟档
    expect(offline).toBe('⚪️【P】离线 上次在线 0.9 小时前（5分钟轮询）')
  })

  it('aligns multi-minute levels to their grid and respects a fixed interval', async () => {
    const harness = createMonitorHarness({ now: 1_000_000 })
    const next = () => harness.state.ensureNextPoll('g1').get('s1')!

    harness.settings.fixedPollInterval = 45
    await harness.check('g1', { gameid: null, name: 'P', personastate: 0, lastlogoff: 900_000 })
    // 固定 45 秒：不足一分钟，仍对齐到下一个整分钟（主循环只在整分钟触发）
    expect(next()).toBe(1_000_020)

    harness.settings.fixedPollInterval = 0
    // 83 分钟前下线 → 10 分钟档；now = 16666 分 40 秒 → 下一个 10 分钟的整点
    await harness.check('g1', { gameid: null, name: 'P', personastate: 0, lastlogoff: 1_000_000 - 83 * 60 })
    expect(next()).toBe(1_000_200)

    // 25 小时前下线 → 20 分钟档，对齐到 20 分钟的整点
    await harness.check('g1', { gameid: null, name: 'P', personastate: 0, lastlogoff: 1_000_000 - 1500 * 60 })
    expect(next()).toBe(1_000_800)

    // 10 分钟前下线 → 3 分钟档：除 1 分钟外的各档都对齐到各自的整点
    await harness.check('g1', { gameid: null, name: 'P', personastate: 0, lastlogoff: 1_000_000 - 600 })
    expect(next()).toBe(1_000_080)

    // 游戏中 → 1 分钟档：只对齐到下一个整分钟
    await harness.check('g1', { gameid: '730', name: 'P', personastate: 1 })
    expect(next()).toBe(1_000_020)
  })

  it('uses the bound nickname over the Steam name and falls back to the SteamID', async () => {
    const harness = createMonitorHarness()
    harness.state.bindings.set('10001', { sid: 's1', nickname: '小明' })
    expect(await harness.check('g1', { gameid: '730', name: 'SteamName' })).toBe('🟢【小明】正在玩 未知游戏（1分钟轮询）')

    harness.state.bindings.set('10001', { sid: 's1', nickname: '*' })
    expect(await harness.check('g1', { gameid: '730', name: 'SteamName' })).toContain('【SteamName】')
    expect(await harness.check('g1', { gameid: '730', name: null })).toContain('【s1】')
  })

  it('forces skipPush for stale startup groups and for groups whose monitor is off', async () => {
    const harness = createMonitorHarness()
    harness.state.startupStaleGroups.set('g1', true)
    await harness.check('g1', { gameid: '730', name: 'P' })
    expect(harness.queuedGroups()).toEqual([])
    expect(harness.sessions.get('g1', 's1')!.state).toBe('playing')

    harness.state.startupStaleGroups.clear()
    harness.state.groupMonitorEnabled.set('g1', false)
    await harness.check('g1', { gameid: null, name: 'P' })
    expect(harness.queuedGroups()).toEqual([])
    // 基线照常更新、数据照常标脏
    expect(harness.state.ensureLastStates('g1').get('s1')!.gameid).toBeNull()
    expect(harness.state.dataDirty).toBe(true)
  })

  it('reports every player as failed when no single sid is given, like the original', async () => {
    // 原实现的判定是 `if not single_sid or status_override is _STATUS_UNSET`：不带 single_sid 时
    // 一律记为“获取失败”。调用方因此总是逐个 sid 调用；这里如实保留该行为。
    const harness = createMonitorHarness()
    harness.state.groupSteamIds.set('g1', ['s1', 's2'])

    const message = await harness.tracker.checkStatusChange('g1', {
      statusOverride: { gameid: '730', name: 'P', personastate: 1 },
    })

    expect(message).toBe('s1: 获取失败\ns2: 获取失败')
    expect(harness.state.ensureLastStates('g1').size).toBe(0)
    expect(harness.sessions.get('g1', 's2')).toBeNull()
  })
})

describe('PresenceNotifyTests (ported from test_presence_notify.py)', () => {
  const online = { personastate: 1, name: 'P' }
  const offline = { personastate: 0, name: 'P' }
  const pendingOf = (harness: MonitorHarness) => harness.state.presencePendingOffline.get('s1')

  it('test_online_transition_enqueues_notification', async () => {
    const harness = createMonitorHarness()
    await check(harness, online, { personastate: 0 })

    const queued = harness.queued('g1')
    expect(queued).toHaveLength(1)
    expect(queued[0]).toMatchObject({ type: 'online', sid: 's1', name: 'P', eventTime: 1700 })
  })

  it('test_offline_transition_creates_debounce_pending_not_push', async () => {
    const harness = createMonitorHarness()
    await check(harness, offline, { personastate: 1 })

    // 下线不即推：进 180 秒防抖待定
    expect(harness.queuedGroups()).not.toContain('g1')
    expect(pendingOf(harness)).toMatchObject({ detectedAt: 1700, deadline: 1700 + 180, onlineMinutes: null })
    expect(harness.state.presenceOnlineSince.has('s1')).toBe(false)
  })

  it('test_offline_notification_carries_online_duration_after_debounce', async () => {
    const harness = createMonitorHarness()
    await check(harness, online, { personastate: 0 }, { now: 1000 })
    expect(harness.state.presenceOnlineSince.get('s1')).toBe(1000)

    // 模拟 flush：合法的「已上线」已发出
    harness.state.pendingNotifications.clear()
    await check(harness, offline, online, { now: 2200 })
    expect(harness.queuedGroups()).not.toContain('g1')
    expect(pendingOf(harness)!.onlineMinutes).toBeCloseTo(20.0)

    // 窗口结束前再做一次新鲜复查（结算要求 75 秒内的离线观测）
    await check(harness, offline, offline, { now: 2320 })

    // 180 秒窗口结束仍离线 → 结算推送（时长用检测时刻算好的值）
    harness.presence.settlePendingOffline(2200 + 180)
    const offlineItem = harness.queued('g1').find((item) => item.type === 'offline')!
    expect(offlineItem.onlineMinutes).toBeCloseTo(20.0)
    expect(offlineItem.eventTime).toBe(2200)
    expect(harness.state.presencePendingOffline.has('s1')).toBe(false)
    expect(harness.state.presenceOnlineSince.has('s1')).toBe(false)
  })

  it('test_recheck_within_window_keeps_pending_and_clamps_poll', async () => {
    const harness = createMonitorHarness()
    await check(harness, offline, { personastate: 1 }, { now: 1000 })

    // 复查仍离线：待定保留，且下次轮询被钳到 60 秒内
    await check(harness, offline, offline, { now: 1100 })

    expect(harness.state.presencePendingOffline.has('s1')).toBe(true)
    expect(harness.state.ensureNextPoll('g1').get('s1')!).toBeLessThanOrEqual(1100 + 60)
    expect(harness.queuedGroups()).not.toContain('g1')
  })

  it('test_online_return_within_window_cancels_pending', async () => {
    const harness = createMonitorHarness()
    await check(harness, online, { personastate: 0 }, { now: 1000 })
    harness.state.pendingNotifications.clear()

    await check(harness, offline, online, { now: 1100 })
    // 窗口内回归上线：取消待定，不推离线也不推上线，在线计时从原始起算点连续
    await check(harness, online, offline, { now: 1200 })

    expect(harness.state.presencePendingOffline.has('s1')).toBe(false)
    expect(harness.queuedGroups()).not.toContain('g1')
    expect(harness.state.presenceOnlineSince.get('s1')).toBe(1000)
  })

  it('test_settle_before_deadline_does_not_push', async () => {
    const harness = createMonitorHarness()
    await check(harness, offline, { personastate: 1 })

    harness.presence.settlePendingOffline(1700 + 179)

    expect(harness.queuedGroups()).not.toContain('g1')
    expect(harness.state.presencePendingOffline.has('s1')).toBe(true)
  })

  it('test_settle_enqueues_for_every_monitoring_group', async () => {
    const harness = createMonitorHarness()
    harness.state.groupSteamIds.set('g2', ['s1'])
    harness.state.runningGroups.add('g2')
    harness.state.ensureLastStates('g1').set('s1', { personastate: 1 })
    harness.state.ensureLastStates('g2').set('s1', { personastate: 1 })

    await check(harness, offline, null, { now: 1700 })
    harness.setNow(1700)
    await harness.check('g2', offline)
    harness.setNow(1820)
    await harness.check('g1', offline)
    await harness.check('g2', offline)

    harness.state.groupMonitorEnabled.set('g1', true)
    harness.state.groupMonitorEnabled.set('g2', false)
    harness.presence.settlePendingOffline(1880)

    expect(harness.queuedTypes('g1')).toEqual(['offline'])
    expect(harness.queuedGroups()).not.toContain('g2')
  })

  it('test_settle_respects_toggled_off_switch', async () => {
    const harness = createMonitorHarness()
    await check(harness, offline, { personastate: 1 })

    harness.settings.enableUserOfflineNotify = false
    harness.presence.settlePendingOffline(1700 + 180)

    expect(harness.queuedGroups()).not.toContain('g1')
    expect(harness.state.presencePendingOffline.has('s1')).toBe(false)
  })

  it('test_same_online_state_backfills_online_since', async () => {
    const harness = createMonitorHarness()

    await check(harness, online, { personastate: 3 })

    expect(harness.state.presenceOnlineSince.get('s1')).toBe(1700)
    expect(harness.queuedGroups()).not.toContain('g1')
  })

  it('test_first_observation_builds_baseline_without_push', async () => {
    const harness = createMonitorHarness()

    await check(harness, online, null)

    expect(harness.queuedGroups()).not.toContain('g1')
    expect(harness.state.ensureLastStates('g1').get('s1')!.personastate).toBe(1)
  })

  it('test_same_presence_state_does_not_push', async () => {
    const harness = createMonitorHarness()

    await check(harness, online, { personastate: 3 })

    expect(harness.queuedGroups()).not.toContain('g1')
  })

  it('test_skip_push_updates_baseline_only', async () => {
    const harness = createMonitorHarness()

    await check(harness, online, { personastate: 0 }, { skipPush: true })

    expect(harness.queuedGroups()).not.toContain('g1')
    expect(harness.state.ensureLastStates('g1').get('s1')!.personastate).toBe(1)
    // skip_push 只抑制推送，在线起始时间仍要记账（后续离线推送的时长依赖它）
    expect(harness.state.presenceOnlineSince.get('s1')).toBe(1700)
  })

  it('test_skip_push_offline_transition_skips_debounce_too', async () => {
    const harness = createMonitorHarness()

    // 启动基线 / 陈旧群：不建防抖待定（避免重放停机期间历史与无谓复查）
    await check(harness, offline, { personastate: 1 }, { skipPush: true })

    expect(harness.queuedGroups()).not.toContain('g1')
    expect(harness.state.presencePendingOffline.has('s1')).toBe(false)
  })

  it('test_game_start_same_round_suppresses_online', async () => {
    const harness = createMonitorHarness()

    await check(harness, { gameid: '730', personastate: 1, name: 'P', gameextrainfo: 'CS2' }, { personastate: 0 })

    expect(harness.queuedTypes('g1')).toEqual(['start'])
  })

  it('test_offline_toggle_disabled', async () => {
    const harness = createMonitorHarness()

    // 开关关闭：既不推送也不建防抖待定
    await check(harness, offline, { personastate: 1 }, { config: { enableUserOfflineNotify: false } })

    expect(harness.queuedGroups()).not.toContain('g1')
    expect(harness.state.presencePendingOffline.has('s1')).toBe(false)
  })

  it('test_multi_group_offline_merge_preserves_earliest_window', async () => {
    const harness = createMonitorHarness()
    harness.state.groupSteamIds.set('g2', ['s1'])
    harness.state.runningGroups.add('g2')
    harness.state.ensureLastStates('g1').set('s1', { personastate: 1 })
    harness.state.ensureLastStates('g2').set('s1', { personastate: 1 })
    harness.state.presenceOnlineSince.set('s1', 900)

    await check(harness, offline, null, { now: 1000 })
    harness.setNow(1060)
    await harness.check('g2', offline)

    expect(pendingOf(harness)).toMatchObject({ detectedAt: 1000, deadline: 1180, lastSeenOfflineAt: 1060 })
    expect(pendingOf(harness)!.onlineMinutes).toBeCloseTo(1.67, 2)
  })

  it('test_skip_push_offline_keeps_pending_after_restart', async () => {
    const harness = createMonitorHarness()
    harness.state.groupSteamIds.set('g2', ['s1'])
    harness.state.runningGroups.add('g2')
    harness.state.ensureLastStates('g1').set('s1', { personastate: 0 })
    harness.state.ensureLastStates('g2').set('s1', { personastate: 1 })
    harness.state.presencePendingOffline.set('s1', {
      detectedAt: 900,
      deadline: 1080,
      lastSeenOfflineAt: 900,
      onlineSince: 800,
      onlineMinutes: 1.67,
      name: 'P',
      avatarUrl: null,
    })

    harness.settings.enableUserOnlineNotify = true
    harness.settings.enableUserOfflineNotify = true
    harness.setNow(1000)
    await harness.check('g2', offline, { skipPush: true })

    expect(pendingOf(harness)).toMatchObject({ deadline: 1080, lastSeenOfflineAt: 1000 })
    expect(pendingOf(harness)!.onlineMinutes).toBeCloseTo(1.67, 2)
    expect(harness.queuedGroups()).not.toContain('g2')
  })

  it('test_settle_defers_stale_observation', async () => {
    const harness = createMonitorHarness()
    await check(harness, offline, { personastate: 1 })

    harness.presence.settlePendingOffline(1700 + 180)

    // 最后一次离线观测已过期（>75s）：保留待定，等待下一轮新鲜快照
    expect(harness.state.presencePendingOffline.has('s1')).toBe(true)
    expect(harness.queuedGroups()).not.toContain('g1')
  })

  it('test_settle_skips_group_not_running', async () => {
    const harness = createMonitorHarness()
    harness.state.groupSteamIds.set('g2', ['s1'])
    harness.state.ensureLastStates('g1').set('s1', { personastate: 1 })

    await check(harness, offline, null, { now: 1700 })
    harness.setNow(1820)
    await harness.check('g1', offline)
    harness.presence.settlePendingOffline(1880)

    expect(harness.queuedTypes('g1')).toEqual(['offline'])
    expect(harness.queuedGroups()).not.toContain('g2')
  })

  it('test_switches_default_off', async () => {
    const harness = createMonitorHarness({ settings: { enableUserOnlineNotify: false, enableUserOfflineNotify: false } })
    harness.state.ensureLastStates('g1').set('s1', { personastate: 0 })
    harness.setNow(1700)

    // 默认关闭：上线只记账不推送
    await harness.check('g1', online)
    expect(harness.queuedGroups()).not.toContain('g1')
    expect(harness.state.presenceOnlineSince.get('s1')).toBe(1700)

    harness.state.ensureLastStates('g1').set('s1', { personastate: 1 })
    harness.setNow(1900)
    // 默认关闭：离线不建待定、不推送
    await harness.check('g1', offline)
    expect(harness.state.presencePendingOffline.has('s1')).toBe(false)
    expect(harness.queuedGroups()).not.toContain('g1')
    expect(harness.state.presenceOnlineSince.has('s1')).toBe(false)
  })
})

describe('PresenceTracker beyond the ported tests', () => {
  const offline = { personastate: 0, name: 'P' }

  it('drops a pending offline entry that has had no fresh evidence for more than 15 minutes', async () => {
    const harness = createMonitorHarness()
    await check(harness, offline, { personastate: 1 })

    harness.presence.settlePendingOffline(1700 + 901)

    expect(harness.state.presencePendingOffline.has('s1')).toBe(false)
    expect(harness.queuedGroups()).not.toContain('g1')
  })

  it('clamps the recheck poll of every running group while a deferred pending entry waits', async () => {
    const harness = createMonitorHarness()
    harness.state.groupSteamIds.set('g2', ['s1'])
    harness.state.runningGroups.add('g2')
    harness.state.ensureNextPoll('g2').set('s1', 99_999)
    await check(harness, offline, { personastate: 1 })

    harness.presence.settlePendingOffline(1700 + 180)

    expect(harness.state.ensureNextPoll('g2').get('s1')).toBe(1880 + 60)
    expect(harness.state.ensureNextPoll('g1').get('s1')).toBeLessThanOrEqual(1760)
  })

  it('does not re-notify another group whose baseline merely lags behind within the hour', async () => {
    const harness = createMonitorHarness()
    harness.state.groupSteamIds.set('g2', ['s1'])
    harness.state.runningGroups.add('g2')
    harness.state.ensureLastStates('g1').set('s1', { personastate: 1 })
    harness.state.ensureLastStates('g2').set('s1', { personastate: 1 })

    await check(harness, offline, null, { now: 1700 })
    await check(harness, offline, offline, { now: 1820 })
    harness.presence.settlePendingOffline(1880)
    expect(harness.queuedTypes('g1')).toEqual(['offline'])
    harness.state.pendingNotifications.clear()

    // g2 的基线仍是在线：它看到“下线转换”，但这次离线刚刚由 g1 结算过 → 不重复推送
    harness.setNow(1900)
    await harness.check('g2', offline)
    expect(harness.queuedGroups()).not.toContain('g2')
    expect(harness.state.presencePendingOffline.has('s1')).toBe(false)
  })

  it('carries the avatar and player name into presence notifications', async () => {
    const harness = createMonitorHarness()

    await check(harness, { personastate: 1, name: 'P', avatarfull: 'https://cdn/full.jpg' }, { personastate: 0 })

    expect(harness.queued('g1')[0]).toMatchObject({ avatarUrl: 'https://cdn/full.jpg' })
  })

  it('falls back to the small avatar when the full one is missing', async () => {
    const harness = createMonitorHarness()

    await check(harness, { personastate: 1, name: 'P', avatar: 'https://cdn/small.jpg' }, { personastate: 0 })

    expect(harness.queued('g1')[0]).toMatchObject({ avatarUrl: 'https://cdn/small.jpg' })
  })
})
