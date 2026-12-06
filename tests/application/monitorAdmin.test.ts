import { describe, expect, it } from 'vitest'
import { TARGET_1, createAdminHarness, groupTarget, type AdminHarness } from '../helpers/monitorHarness.js'

const SID = '76561198000000001'
const SID2 = '76561198000000002'

/** 把名单与分发路由显示成普通对象，便于逐字比较。 */
const groupsOf = (harness: AdminHarness) => Object.fromEntries(harness.state.groupSteamIds)
const pushOf = (harness: AdminHarness) => Object.fromEntries(harness.state.pushGroups)

describe('MonitorAdminService (ported from test_monitor_admin.py)', () => {
  it('test_add_player_rejects_empty_group_id', async () => {
    const harness = createAdminHarness()

    const result = await harness.admin.addPlayer('', SID)

    expect(result.changed).toBe(false)
    expect(result.message).toBe('invalid group_id')
    expect(groupsOf(harness)).toEqual({})
  })

  it('test_add_group_rejects_empty_group_id', async () => {
    const harness = createAdminHarness()

    const result = await harness.admin.addGroup('')

    expect(result.changed).toBe(false)
    expect(result.message).toBe('invalid group_id')
    expect(groupsOf(harness)).toEqual({})
  })

  it('test_add_player_creates_primary_monitor_when_unassigned', async () => {
    const harness = createAdminHarness({ groups: { 111: [] } })

    const result = await harness.admin.addPlayer('111', SID)

    expect(result.changed).toBe(true)
    expect(result.message).toBe('added as primary monitor')
    expect(groupsOf(harness)).toEqual({ 111: [SID] })
    expect(pushOf(harness)).toEqual({})
    expect(harness.saveCount('groups')).toBe(1)
    expect(harness.saveCount('pushGroups')).toBe(0)
  })

  it('test_add_player_uses_push_group_when_primary_exists_elsewhere', async () => {
    const harness = createAdminHarness({ groups: { 111: [SID], 222: [] } })

    const result = await harness.admin.addPlayer('222', SID)

    expect(result.changed).toBe(true)
    expect(result.message).toBe('added as push group')
    expect(groupsOf(harness)).toEqual({ 111: [SID], 222: [] })
    expect(pushOf(harness)).toEqual({ [SID]: ['222'] })
    expect(harness.saveCount('groups')).toBe(0)
    expect(harness.saveCount('pushGroups')).toBe(1)
  })

  it('test_add_player_push_group_is_idempotent', async () => {
    const harness = createAdminHarness({ groups: { 111: [SID], 222: [] }, pushGroups: { [SID]: ['222'] } })

    const result = await harness.admin.addPlayer('222', SID)

    expect(result.changed).toBe(false)
    expect(result.message).toBe('already push group')
    expect(pushOf(harness)).toEqual({ [SID]: ['222'] })
    expect(harness.saveCount('groups')).toBe(0)
    expect(harness.saveCount('pushGroups')).toBe(0)
  })

  it('test_existing_primary_monitor_takes_precedence_over_group_limit', async () => {
    const harness = createAdminHarness({ groups: { 111: [SID], 222: ['other'] } })

    const result = await harness.admin.addPlayer('222', SID)

    expect(result.changed).toBe(true)
    expect(result.message).toBe('added as push group')
    expect(groupsOf(harness)).toEqual({ 111: [SID], 222: ['other'] })
    expect(pushOf(harness)).toEqual({ [SID]: ['222'] })
  })

  it('honours the per-group limit for new primary monitors', async () => {
    const harness = createAdminHarness({ groups: { 111: ['a', 'b', 'c', 'd', 'e'] } })

    const result = await harness.admin.addPlayer('111', SID)

    expect(result).toEqual({ changed: false, message: 'group limit reached (5)' })
    expect(groupsOf(harness)).toEqual({ 111: ['a', 'b', 'c', 'd', 'e'] })
  })

  it('test_remove_player_from_push_group_keeps_primary_monitor', async () => {
    const harness = createAdminHarness({ groups: { 111: [SID], 222: [] }, pushGroups: { [SID]: ['222', '333'] } })

    const result = await harness.admin.removePlayer('222', SID)

    expect(result.changed).toBe(true)
    expect(result.message).toBe('removed push route')
    expect(groupsOf(harness)).toEqual({ 111: [SID], 222: [] })
    expect(pushOf(harness)).toEqual({ [SID]: ['333'] })
  })

  it('test_add_players_reports_primary_push_and_existing', async () => {
    const harness = createAdminHarness({ groups: { 111: [SID], 222: [] } })

    const result = await harness.admin.addPlayers('222', [SID, SID2], {
      bindQq: '10001',
      bindNickname: '猫',
      notifyTarget: groupTarget('222'),
    })

    expect(result.added).toEqual([SID2])
    expect(result.started).toBe(true)
    expect(result.message).toContain('已为本群添加SteamID: 76561198000000002')
    expect(result.message).toContain('已自动设置为分发路由')
    expect(result.message).toContain('主监控群：111')
    expect(result.message).toContain('监控已自动启动')
    expect(pushOf(harness)).toEqual({ [SID]: ['222'] })
    expect(groupsOf(harness)).toEqual({ 111: [SID], 222: [SID2] })
    expect(Object.fromEntries(harness.state.bindings)).toEqual({ 10001: { sid: SID2, nickname: '猫' } })
    expect([...harness.state.runningGroups]).toEqual(['222'])
    expect(harness.state.notifyTargets.get('222')).toEqual(groupTarget('222'))
  })

  it('test_add_players_does_not_restart_running_group', async () => {
    const harness = createAdminHarness({ groups: { 111: [] }, running: ['111'] })

    const result = await harness.admin.addPlayers('111', [SID])

    expect(result.added).toEqual([SID])
    expect(result.started).toBe(false)
    expect(result.message).not.toContain('监控已自动启动')
  })

  it('test_bind_player_writes_qq_and_remark_records', async () => {
    const harness = createAdminHarness({ groups: { 111: [SID] } })

    expect(await harness.admin.bindPlayer(SID, { qq: '10001', nickname: '猫' })).toBe(true)
    expect(Object.fromEntries(harness.state.bindings)).toEqual({ 10001: { sid: SID, nickname: '猫' } })
    expect(harness.saveCount('bindings')).toBe(1)

    expect(await harness.admin.bindPlayer(SID, { nickname: '备注名' })).toBe(true)
    expect(harness.state.bindings.get('10001')!.nickname).toBe('备注名')
    expect(harness.saveCount('bindings')).toBe(2)

    expect(await harness.admin.bindPlayer(SID2, { nickname: '路人' })).toBe(true)
    expect(harness.state.bindings.get(`__remark:${SID2}`)).toEqual({ sid: SID2, nickname: '路人' })
    // 既没有 QQ 也没有备注：什么都不写
    expect(await harness.admin.bindPlayer(SID, {})).toBe(false)
    expect(harness.saveCount('bindings')).toBe(3)
  })

  it('test_remove_player_from_primary_promotes_and_migrates_runtime_state', async () => {
    const harness = createAdminHarness({ groups: { 111: [SID], 222: [] }, pushGroups: { [SID]: ['222', '333'] } })
    harness.state.groupLastStates.set('111', new Map([[SID, { gameid: '1' }]]))
    harness.state.nextPollTime.set('111', new Map([[SID, 20]]))

    const result = await harness.admin.removePlayer('111', SID)

    expect(result.changed).toBe(true)
    expect(result.message).toContain('promoted 222 as new primary')
    expect(groupsOf(harness)).toEqual({ 222: [SID] })
    expect(pushOf(harness)).toEqual({ [SID]: ['333'] })
    // 运行态数据随晋升迁移到新主群，原主群残留被清理
    expect(Object.fromEntries(harness.state.groupLastStates)).toEqual({ 222: new Map([[SID, { gameid: '1' }]]) })
    expect(Object.fromEntries(harness.state.nextPollTime)).toEqual({ 222: new Map([[SID, 20]]) })
    expect(harness.saveCount('sessions')).toBe(1)
  })

  it('test_add_push_route_requires_primary_and_is_idempotent', async () => {
    const harness = createAdminHarness({ groups: { 111: [SID] } })

    const missing = await harness.admin.addPushRoute('222', SID2)
    expect(missing.changed).toBe(false)
    expect(missing.message).toContain('未找到已轮询该SteamID的主群')

    const primary = await harness.admin.addPushRoute('111', SID)
    expect(primary.changed).toBe(false)
    expect(primary.message).toContain('主监控群')
    expect(pushOf(harness)).toEqual({})

    const added = await harness.admin.addPushRoute('222', SID, groupTarget('222'))
    expect(added.changed).toBe(true)
    expect(pushOf(harness)).toEqual({ [SID]: ['222'] })
    expect(harness.state.notifyTargets.get('222')).toEqual(groupTarget('222'))
    expect(harness.saveCount('notifyTargets')).toBe(1)

    const again = await harness.admin.addPushRoute('222', SID)
    expect(again.changed).toBe(false)
    expect(again.message).toBe('本群已在该SteamID的推送组中。')
  })

  it('test_add_push_route_accepts_qq_official_group_openid', async () => {
    const harness = createAdminHarness({ groups: { GROUP_OPENID_1: [SID] } })

    const result = await harness.admin.addPushRoute('GROUP_OPENID_2', SID, groupTarget('GROUP_OPENID_2'))

    expect(result.changed).toBe(true)
    expect(pushOf(harness)).toEqual({ [SID]: ['GROUP_OPENID_2'] })
    expect(harness.state.notifyTargets.get('GROUP_OPENID_2')).toEqual(groupTarget('GROUP_OPENID_2'))
  })

  it('test_add_player_push_group_records_notify_session', async () => {
    const harness = createAdminHarness({ groups: { GROUP_OPENID_1: [SID], GROUP_OPENID_2: [] } })

    const result = await harness.admin.addPlayer('GROUP_OPENID_2', SID, groupTarget('GROUP_OPENID_2'))

    expect(result.message).toBe('added as push group')
    expect(pushOf(harness)).toEqual({ [SID]: ['GROUP_OPENID_2'] })
    expect(harness.state.notifyTargets.get('GROUP_OPENID_2')).toEqual(groupTarget('GROUP_OPENID_2'))
  })

  it('test_remove_push_route_uses_explicit_target_message', async () => {
    const harness = createAdminHarness({ groups: { 111: [SID] }, pushGroups: { [SID]: ['222'] } })

    const result = await harness.admin.removePushRoute('222', SID, { explicitTarget: true })

    expect(result.changed).toBe(true)
    expect(result.message).toBe(`已从 SteamID ${SID} 的联动推送组中移除群 222。`)
    expect(pushOf(harness)).toEqual({})
  })

  it('test_remove_group_clears_primary_routes_and_runtime_state', async () => {
    const harness = createAdminHarness({
      groups: { 111: [SID], 222: [SID2] },
      pushGroups: { [SID]: ['222'], [SID2]: ['111'] },
      running: ['111', '222'],
    })
    harness.state.groupMonitorEnabled.set('111', true)
    harness.state.groupMonitorEnabled.set('222', true)
    harness.state.notifyTargets.set('111', groupTarget('111'))
    harness.state.notifyTargets.set('222', groupTarget('222'))
    harness.state.groupLastStates.set('111', new Map([[SID, { gameid: '1' }]]))
    harness.state.nextPollTime.set('111', new Map([[SID, 1]]))

    const missing = await harness.admin.removeGroup('333')
    expect(missing.changed).toBe(false)
    expect(missing.message).toContain('无需清理')

    const result = await harness.admin.removeGroup('111')

    expect(result.changed).toBe(true)
    expect(groupsOf(harness)).toEqual({ 222: [SID2] })
    expect(pushOf(harness)).toEqual({})
    expect(harness.state.runningGroups.has('111')).toBe(false)
    expect(harness.state.groupMonitorEnabled.has('111')).toBe(false)
    expect(harness.state.notifyTargets.has('111')).toBe(false)
    expect(harness.state.groupLastStates.size).toBe(0)
    expect(harness.owned.calls).toEqual(['prune'])
  })

  it('test_clear_all_ids_wipes_watchlists_and_runtime_state', async () => {
    const harness = createAdminHarness({ groups: { 111: [SID] }, pushGroups: { [SID]: ['222'] }, running: ['111'] })
    harness.state.groupMonitorEnabled.set('111', true)
    harness.state.notifyTargets.set('111', groupTarget('111'))
    harness.state.groupLastStates.set('111', new Map([[SID, { gameid: '1' }]]))
    harness.state.nextPollTime.set('111', new Map([[SID, 1]]))
    await harness.sessions.handle('111', SID, '730', 1000, { playerName: 'P' })

    const result = await harness.admin.clearAllIds()

    expect(result.changed).toBe(true)
    expect(groupsOf(harness)).toEqual({})
    expect(pushOf(harness)).toEqual({})
    expect(harness.state.runningGroups.size).toBe(0)
    expect(harness.state.notifyTargets.size).toBe(0)
    expect(harness.state.groupLastStates.size).toBe(0)
    expect(harness.state.nextPollTime.size).toBe(0)
    expect(harness.sessions.get('111', SID)).toBeNull()
    expect(harness.owned.calls).toEqual(['clear'])
  })

  it('manages bindings directly', async () => {
    const harness = createAdminHarness()

    expect(await harness.admin.removeBinding('10001')).toBe(false)
    expect(await harness.admin.updateBindingNickname('10001', 'x')).toBe(false)

    await harness.admin.setBinding('10001', SID, '猫')
    expect(harness.state.bindings.get('10001')).toEqual({ sid: SID, nickname: '猫' })
    expect(await harness.admin.updateBindingNickname('10001', '狗')).toBe(true)
    expect(harness.state.bindings.get('10001')!.nickname).toBe('狗')
    expect(await harness.admin.removeBinding('10001')).toBe(true)
    expect(harness.state.bindings.size).toBe(0)
  })

  it('lists the direct and routed players of a group with the most relevant state', async () => {
    const harness = createAdminHarness({
      groups: { 111: [SID], 222: [] },
      pushGroups: { [SID]: ['222'], [SID2]: ['222'] },
    })
    harness.state.groupLastStates.set('111', new Map([[SID, { gameid: '730' }]]))
    harness.state.groupLastStates.set('222', new Map([[SID, { gameid: 'own' }]]))

    const players = harness.admin.listGroupPlayers('222')

    expect(players).toEqual([
      { sid: SID, state: { gameid: 'own' } },
      { sid: SID2, state: {} },
    ])
    expect(harness.admin.listGroupPlayers('111')).toEqual([{ sid: SID, state: { gameid: '730' } }])
    expect(harness.admin.listGroupPlayers('999')).toEqual([])
  })
})

describe('MonitorAdminService promotion (ported from test_monitor_admin_promotion.py)', () => {
  const lastStates = (harness: AdminHarness) => Object.fromEntries(harness.state.groupLastStates)
  const nextPolls = (harness: AdminHarness) => Object.fromEntries(harness.state.nextPollTime)

  it('test_remove_primary_with_single_push_route_promotes_it', async () => {
    const harness = createAdminHarness({ groups: { 111: [SID] }, pushGroups: { [SID]: ['222'] } })
    harness.state.groupLastStates.set('111', new Map([[SID, { gameid: '730', name: 'Player' }]]))
    harness.state.nextPollTime.set('111', new Map([[SID, 100]]))

    const result = await harness.admin.removePlayer('111', SID)

    expect(result.changed).toBe(true)
    expect(result.message).toContain('promoted 222 as new primary')
    expect(groupsOf(harness)).toEqual({ 222: [SID] })
    expect(pushOf(harness)).toEqual({})
    expect(lastStates(harness)).toEqual({ 222: new Map([[SID, { gameid: '730', name: 'Player' }]]) })
    expect(nextPolls(harness)).toEqual({ 222: new Map([[SID, 100]]) })
  })

  it('test_remove_primary_with_multiple_push_routes_promotes_first', async () => {
    const harness = createAdminHarness({ groups: { 111: [SID] }, pushGroups: { [SID]: ['222', '333', '444'] } })
    harness.state.groupLastStates.set('111', new Map([[SID, { gameid: '570' }]]))

    const result = await harness.admin.removePlayer('111', SID)

    expect(result.changed).toBe(true)
    expect(result.message).toContain('promoted 222 as new primary')
    expect(groupsOf(harness)).toEqual({ 222: [SID] })
    expect(pushOf(harness)).toEqual({ [SID]: ['333', '444'] })
    expect(lastStates(harness)).toEqual({ 222: new Map([[SID, { gameid: '570' }]]) })
  })

  it('test_remove_primary_prefers_running_group_for_promotion', async () => {
    const harness = createAdminHarness({ groups: { 111: [SID] }, pushGroups: { [SID]: ['222', '333'] }, running: ['333'] })
    harness.state.groupLastStates.set('111', new Map([[SID, { gameid: '440' }]]))

    const result = await harness.admin.removePlayer('111', SID)

    expect(result.changed).toBe(true)
    expect(result.message).toContain('promoted 333 as new primary')
    expect(groupsOf(harness)).toEqual({ 333: [SID] })
    expect(pushOf(harness)).toEqual({ [SID]: ['222'] })
  })

  it('test_remove_primary_without_push_routes_fully_deletes', async () => {
    const harness = createAdminHarness({ groups: { 111: [SID] } })
    harness.state.groupLastStates.set('111', new Map([[SID, { gameid: '730' }]]))
    harness.state.nextPollTime.set('111', new Map([[SID, 50]]))

    const result = await harness.admin.removePlayer('111', SID)

    expect(result.changed).toBe(true)
    expect(result.message).toBe('removed primary monitor and all push routes')
    expect(groupsOf(harness)).toEqual({})
    expect(pushOf(harness)).toEqual({})
    expect(harness.state.groupLastStates.size).toBe(0)
    expect(harness.state.nextPollTime.size).toBe(0)
  })

  it('test_remove_push_route_does_not_trigger_promotion', async () => {
    const harness = createAdminHarness({ groups: { 111: [SID] }, pushGroups: { [SID]: ['222', '333'] } })

    const result = await harness.admin.removePlayer('222', SID)

    expect(result.changed).toBe(true)
    expect(result.message).toBe('removed push route')
    expect(groupsOf(harness)).toEqual({ 111: [SID] })
    expect(pushOf(harness)).toEqual({ [SID]: ['333'] })
  })

  it('test_promotion_migrates_all_state_data', async () => {
    const harness = createAdminHarness({ groups: { 111: [SID] }, pushGroups: { [SID]: ['222'] } })
    harness.state.groupLastStates.set('111', new Map([[SID, { gameid: '730', name: 'Test' }]]))
    harness.state.groupLastQuitTimes.set('111', new Map([[SID, new Map([['730', 12345]])]]))
    harness.state.nextPollTime.set('111', new Map([[SID, 99.9]]))

    const result = await harness.admin.removePlayer('111', SID)

    expect(result.changed).toBe(true)
    expect(lastStates(harness)).toEqual({ 222: new Map([[SID, { gameid: '730', name: 'Test' }]]) })
    expect(Object.fromEntries(harness.state.groupLastQuitTimes)).toEqual({
      222: new Map([[SID, new Map([['730', 12345]])]]),
    })
    expect(nextPolls(harness)).toEqual({ 222: new Map([[SID, 99.9]]) })
  })

  it('test_promotion_cleans_original_primary_when_empty', async () => {
    const harness = createAdminHarness({
      groups: { 111: [SID] },
      pushGroups: { [SID]: ['222'] },
      running: ['111'],
    })
    harness.state.groupMonitorEnabled.set('111', true)
    harness.state.notifyTargets.set('111', groupTarget('111'))

    const result = await harness.admin.removePlayer('111', SID)

    expect(result.changed).toBe(true)
    expect(harness.state.groupSteamIds.has('111')).toBe(false)
    expect(harness.state.runningGroups.has('111')).toBe(false)
    expect(harness.state.groupMonitorEnabled.has('111')).toBe(false)
    expect(harness.state.notifyTargets.has('111')).toBe(false)
    expect(harness.saveCount('switches')).toBe(1)
    expect(harness.saveCount('notifyTargets')).toBe(1)
  })

  it('test_promotion_preserves_original_primary_if_has_other_players', async () => {
    const harness = createAdminHarness({ groups: { 111: [SID, SID2] }, pushGroups: { [SID]: ['222'] } })
    harness.state.groupLastStates.set(
      '111',
      new Map([
        [SID, { gameid: '730' }],
        [SID2, { gameid: '570' }],
      ]),
    )

    const result = await harness.admin.removePlayer('111', SID)

    expect(result.changed).toBe(true)
    expect(groupsOf(harness)).toEqual({ 111: [SID2], 222: [SID] })
    expect(lastStates(harness)).toEqual({
      111: new Map([[SID2, { gameid: '570' }]]),
      222: new Map([[SID, { gameid: '730' }]]),
    })
    // 原主群还有别的玩家：不停止它的监控
    expect(harness.saveCount('switches')).toBe(0)
  })
})

describe('PresenceCleanupTests (ported from test_presence_cleanup.py)', () => {
  const seedPresence = (harness: AdminHarness) => {
    harness.state.presenceOnlineSince.set('s1', 1000)
    harness.state.presenceOnlineSince.set('s2', 900)
    harness.state.presencePendingOffline.set('s1', {
      detectedAt: 1000,
      deadline: 1180,
      lastSeenOfflineAt: 1000,
      onlineSince: null,
      onlineMinutes: null,
      name: 's1',
      avatarUrl: null,
    })
    harness.state.presencePendingOffline.set('s2', {
      detectedAt: 900,
      deadline: 1080,
      lastSeenOfflineAt: 900,
      onlineSince: null,
      onlineMinutes: null,
      name: 's2',
      avatarUrl: null,
    })
    harness.state.presenceSettledOfflineAt.set('s1', 1000)
  }

  it('test_remove_player_clears_presence_state', async () => {
    const harness = createAdminHarness({ groups: { g1: ['s1', 's2'], g2: ['s1'] } })
    seedPresence(harness)

    await harness.admin.removePlayer('g1', 's1')

    expect(harness.state.presenceOnlineSince.has('s1')).toBe(false)
    expect(harness.state.presencePendingOffline.has('s1')).toBe(false)
    expect(harness.state.presenceSettledOfflineAt.has('s1')).toBe(false)
    // 其他玩家不受影响
    expect(harness.state.presenceOnlineSince.has('s2')).toBe(true)
    // 没有分发路由：s1 从所有群（含 g2）里彻底删除，变空的 g2 一并注销
    expect(groupsOf(harness)).toEqual({ g1: ['s2'] })
    expect(harness.state.notifyTargets.has('g2')).toBe(false)
  })

  it('test_remove_group_keeps_presence_for_shared_sid', async () => {
    const harness = createAdminHarness({ groups: { g1: ['s1', 's2'], g2: ['s1'] } })
    seedPresence(harness)

    await harness.admin.removeGroup('g1')

    // s1 仍被 g2 监控，presence 必须保留
    expect(harness.state.presenceOnlineSince.has('s1')).toBe(true)
    expect(harness.state.presencePendingOffline.has('s1')).toBe(true)
    // s2 只在 g1，删除后清理
    expect(harness.state.presenceOnlineSince.has('s2')).toBe(false)
    expect(harness.state.presencePendingOffline.has('s2')).toBe(false)
  })

  it('test_clear_all_ids_clears_presence_state', async () => {
    const harness = createAdminHarness({ groups: { g1: ['s1', 's2'], g2: ['s1'] } })
    seedPresence(harness)

    await harness.admin.clearAllIds()

    expect(harness.state.presenceOnlineSince.size).toBe(0)
    expect(harness.state.presencePendingOffline.size).toBe(0)
    expect(harness.state.presenceSettledOfflineAt.size).toBe(0)
  })

  it('forgets achievement state and pending notifications of a fully removed player', async () => {
    const harness = createAdminHarness({ groups: { g1: ['s1', 's2'] } })
    harness.state.notifyTargets.set('g1', TARGET_1)
    harness.pipeline.enqueue('g1', [
      { type: 'end', sid: 's1', gameid: '730', quitTime: 5, durationStr: '1.0分钟' },
      { type: 'end', sid: 's2', gameid: '730', quitTime: 5, durationStr: '1.0分钟' },
    ])
    harness.state.bindings.set('10001', { sid: 's1', nickname: '猫' })

    await harness.admin.removePlayer('g1', 's1')

    expect(harness.achievements.forgotten).toEqual([{ steamId: 's1' }])
    expect(harness.queuedTypes('g1')).toEqual(['end'])
    expect(harness.state.bindings.size).toBe(0)
    expect(harness.owned.calls).toEqual(['forget:s1'])
    expect(harness.saveCount('sessions')).toBe(1)
  })
})
