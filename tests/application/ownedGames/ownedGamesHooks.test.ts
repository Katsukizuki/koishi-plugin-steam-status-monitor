import { describe, expect, it } from 'vitest'
import { MonitorAdminService } from '../../../src/application/monitoring/monitorAdminService.js'
import { createAdminHarness } from '../../helpers/monitorHarness.js'
import { createCapturingLogger } from '../../helpers/harness.js'
import { createOwnedGamesHarness } from './ownedGamesHarness.js'

function ownedAdmin(options: Parameters<typeof createAdminHarness>[0] = {}) {
  const harness = createAdminHarness(options)
  // 让游戏库服务与管理服务共享同一个 MonitorState，直接验证联动钩子。
  const owned = createOwnedGamesHarness({}, undefined, harness.state, false)
  const admin = new MonitorAdminService({
    state: harness.state, persistence: harness.persistence, control: harness.control,
    sessions: harness.sessions, achievements: harness.achievements, ownedGames: owned.service,
    maxGroupSize: options.maxGroupSize ?? 5, logger: createCapturingLogger().logger,
  })
  return { ...harness, owned, admin }
}

describe('OwnedGamesCleanupHookTests (ported from test_owned_games_hooks.py)', () => {
  it('test_full_delete_forgets_snapshot', async () => {
    const h = ownedAdmin({ groups: { '111': ['s1'] } })
    const result = await h.admin.removePlayer('111', 's1')
    expect(result.changed).toBe(true)
    expect(h.owned.service.players.size).toBe(0)
  })

  it('test_push_route_removal_keeps_snapshot', async () => {
    const h = ownedAdmin({ groups: { '111': ['s1'] }, pushGroups: { s1: ['222'] } })
    h.owned.service.players.set('s1', { ids: [1], baselineAt: 1, lastOkAt: 1, failCount: 0, grace: new Map(), pending: [], recent: [] })
    await h.admin.removePlayer('222', 's1')
    expect(h.owned.service.players.has('s1')).toBe(true)
  })

  it('test_promotion_keeps_snapshot', async () => {
    const h = ownedAdmin({ groups: { '111': ['s1'] }, pushGroups: { s1: ['222'] } })
    h.owned.service.players.set('s1', { ids: [1], baselineAt: 1, lastOkAt: 1, failCount: 0, grace: new Map(), pending: [], recent: [] })
    const result = await h.admin.removePlayer('111', 's1')
    expect(result.message).toContain('promoted')
    expect(h.owned.service.players.has('s1')).toBe(true)
  })

  it('test_remove_group_prunes_orphan_snapshots', async () => {
    const h = ownedAdmin({ groups: { '111': ['s1'] } })
    h.owned.service.players.set('s1', { ids: [1], baselineAt: 1, lastOkAt: 1, failCount: 0, grace: new Map(), pending: [], recent: [] })
    await h.admin.removeGroup('111')
    expect(h.owned.service.players.size).toBe(0)
  })

  it('test_clear_all_ids_clears_snapshots', async () => {
    const h = ownedAdmin({ groups: { '111': ['s1'] } })
    h.owned.service.players.set('s1', { ids: [1], baselineAt: 1, lastOkAt: 1, failCount: 0, grace: new Map(), pending: [], recent: [] })
    await h.admin.clearAllIds()
    expect(h.owned.service.players.size).toBe(0)
  })
})
