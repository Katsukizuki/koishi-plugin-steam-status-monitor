import { describe, expect, it } from 'vitest'
import { OwnedGamesRateLimited, OwnedGamesInvisible } from '../../../src/infrastructure/steam/errors.js'
import { InMemoryOwnedGamesStore, newOwnedPlayerState } from '../../../src/infrastructure/ownedGames/ownedGamesStore.js'
import { OWNED_SID, createOwnedGamesHarness, games } from './ownedGamesHarness.js'
import { createAbortError } from '../../../src/application/ports/clock.js'

describe('OwnedGamesService (ported from test_owned_games_service.py)', () => {
  it('test_first_sync_builds_baseline_without_announce', async () => {
    const h = createOwnedGamesHarness()
    h.fetchQueue.push(games(1, 2))
    const summary = await h.service.syncAll(true)
    const state = h.service.players.get(OWNED_SID)!
    expect(state.ids).toEqual([1, 2])
    expect(state.baselineAt).toBeGreaterThan(0)
    expect(summary.baselines).toBe(1)
    expect(h.sent).toEqual([])
  })

  it('test_new_game_detected_and_announced', async () => {
    const h = createOwnedGamesHarness()
    h.fetchQueue.push(games(1, 2), games(1, 2, 3))
    await h.service.syncAll(true)
    const summary = await h.service.syncAll()
    const notis = h.sentNotifications()
    expect(summary.added).toBe(1)
    expect(notis).toHaveLength(1)
    expect(notis[0]).toMatchObject({ type: 'owned', gameid: '3', game: '游戏3', ownedCount: 3 })
    expect(h.service.players.get(OWNED_SID)!.pending).toEqual([])
    expect(h.service.players.get(OWNED_SID)!.recent.at(-1)?.name).toBe('游戏3')
  })

  it('test_invisible_response_keeps_baseline', async () => {
    const h = createOwnedGamesHarness()
    h.fetchQueue.push(games(1, 2), new OwnedGamesInvisible('不可见'))
    await h.service.syncAll(true)
    const summary = await h.service.syncAll()
    expect(summary.failed).toBe(1)
    expect(h.service.players.get(OWNED_SID)!.ids).toEqual([1, 2])
    expect(h.sent).toEqual([])
  })

  it('test_rate_limited_sets_global_backoff', async () => {
    const h = createOwnedGamesHarness()
    h.fetchQueue.push(new OwnedGamesRateLimited('限流'))
    const summary = await h.service.syncAll()
    expect(summary.failed).toBe(1)
    expect(h.service.backoffUntil).toBeGreaterThan(0)
  })

  it('test_grace_suppresses_reappear', async () => {
    const h = createOwnedGamesHarness()
    h.fetchQueue.push(games(1, 2), games(1), games(1, 2))
    await h.service.syncAll(true)
    await h.service.syncAll()
    expect(h.service.players.get(OWNED_SID)!.grace.has('2')).toBe(true)
    const summary = await h.service.syncAll()
    expect(summary.added).toBe(0)
    expect(h.sent).toEqual([])
  })

  it('test_multi_group_single_fetch_and_multi_route', async () => {
    const h = createOwnedGamesHarness()
    h.state.groupSteamIds.set('222', [OWNED_SID])
    h.state.runningGroups.add('222')
    h.fetchQueue.push(games(1), games(1, 9))
    await h.service.syncAll(true)
    expect(h.fetchCalls).toHaveLength(1)
    await h.service.syncAll()
    expect(h.fetchCalls).toHaveLength(2)
    expect(h.sent.map((entry) => entry.groupId).sort()).toEqual(['111', '222'])
  })

  it('test_failed_delivery_kept_in_pending_then_retried', async () => {
    const h = createOwnedGamesHarness()
    h.fetchQueue.push(games(1), games(1, 2))
    await h.service.syncAll(true)
    h.setSendShouldFail(true)
    await h.service.syncAll()
    const state = h.service.players.get(OWNED_SID)!
    expect(state.pending).toHaveLength(1)
    expect(state.pending[0]!.deliveries).toHaveLength(1)
    h.setSendShouldFail(false)
    expect(await h.service.retryPending()).toBe(1)
    expect(h.service.players.get(OWNED_SID)!.pending).toEqual([])
    expect(h.sent).toHaveLength(2)
  })

  it('test_pending_survives_restart_and_retries', async () => {
    const h = createOwnedGamesHarness()
    h.fetchQueue.push(games(1), games(1, 2))
    await h.service.syncAll(true)
    h.setSendShouldFail(true)
    await h.service.syncAll()
    await h.store.flush()
    const restartedStore = new InMemoryOwnedGamesStore(h.store.snapshot())
    await restartedStore.load()
    const restarted = createOwnedGamesHarness({}, restartedStore)
    expect(await restarted.service.retryPending()).toBe(1)
    expect(restarted.sent).toHaveLength(1)
    expect(restarted.service.players.get(OWNED_SID)!.pending).toEqual([])
  })

  it('test_disabled_switch_skips_announce_but_advances_baseline', async () => {
    const h = createOwnedGamesHarness()
    h.fetchQueue.push(games(1), games(1, 2))
    await h.service.syncAll(true)
    h.settings.enableOwnedGamesNotify = false
    await h.service.syncAll()
    expect(h.sent).toEqual([])
    expect(h.service.players.get(OWNED_SID)!.pending).toEqual([])
    expect(h.service.players.get(OWNED_SID)!.ids).toEqual([1, 2])
  })

  it('test_filter_blacklist_and_ignore_appids', async () => {
    const h = createOwnedGamesHarness({ gameFilterMode: '黑名单', gameFilterIds: '3', ownedGamesIgnoreAppids: '4' })
    h.fetchQueue.push(games(1), games(1, 3, 4))
    await h.service.syncAll(true)
    const summary = await h.service.syncAll()
    expect(summary.added).toBe(0)
    expect(h.sent).toEqual([])
    expect(h.service.players.get(OWNED_SID)!.ids).toEqual([1, 3, 4])
  })

  it('test_max_per_notify_caps_render_flag', async () => {
    const h = createOwnedGamesHarness({ ownedGamesMaxPerNotify: 1 })
    h.fetchQueue.push(games(1), games(1, 2, 3))
    await h.service.syncAll(true)
    await h.service.syncAll()
    const notis = h.sentNotifications()
    expect(notis).toHaveLength(2)
    expect(notis.map((noti) => noti.render)).toEqual([true, false])
  })

  it('test_sync_group_with_report_baseline_only', async () => {
    const h = createOwnedGamesHarness()
    h.state.groupSteamIds.set('111', [OWNED_SID, '76561198000000002'])
    h.fetchQueue.push(games(1), games(2))
    const result = await h.service.syncGroupWithReport('111')
    expect(result).toEqual({ players: 2, baselines: 2, added: 0, failed: 0 })
    expect(h.sent).toEqual([])
  })

  it('keeps remaining pending groups when sending is aborted', async () => {
    const h = createOwnedGamesHarness()
    const state = newOwnedPlayerState()
    state.ids = [730]
    h.store.players.set(OWNED_SID, state)
    const item = {
      appid: '730', name: 'CS2', addedAt: 1, tries: 0, render: true,
      groups: ['111', '222'], deliveries: [],
    }
    h.setSender(async () => { throw createAbortError() })
    await expect(h.service['flushItemOnce'](OWNED_SID, state, item)).rejects.toMatchObject({ name: 'AbortError' })
    expect(item.groups).toEqual(['111', '222'])
  })

  it('test_budget_available_resets_on_new_day', async () => {
    const h = createOwnedGamesHarness()
    Object.assign(h.service, { dayKey: 'old-day', dayCalls: 999999 })
    expect(h.service.budgetAvailable()).toBe(true)
    h.service.dayCalls = 3000
    expect(h.service.budgetAvailable()).toBe(false)
  })

  it('test_list_for_sender_requires_binding', async () => {
    const h = createOwnedGamesHarness()
    expect(await h.service.listForSender('10001')).toHaveProperty('error')
  })

  it('test_list_for_sender_uses_snapshot_then_live_search', async () => {
    const h = createOwnedGamesHarness()
    h.fetchQueue.push(games(1, 2))
    await h.service.syncAll(true)
    h.state.bindings.set('10001', { sid: OWNED_SID, nickname: '阿猫' })
    const summary = await h.service.listForSender('10001')
    expect(summary.total_owned).toBe(2)
    expect(h.fetchCalls.at(-1)!.includeAppinfo).toBe(false)
    h.fetchQueue.push([{ appid: 1, name: 'Dota 2' }, { appid: 2, name: '传送门' }])
    const found = await h.service.listForSender('10001', 'dota')
    expect(found.matched).toBe(1)
    expect(found.games![0]!.name).toBe('Dota 2')
    expect(h.fetchCalls.at(-1)!.includeAppinfo).toBe(true)
  })

  it('test_forget_and_clear', async () => {
    const h = createOwnedGamesHarness()
    h.fetchQueue.push(games(1))
    await h.service.syncAll(true)
    expect(h.service.forget(OWNED_SID)).toBe(true)
    expect(h.service.players).toEqual(new Map())
    h.service.players.set('x', newOwnedPlayerState())
    h.service.clear()
    expect(h.service.players).toEqual(new Map())
  })

  it('test_admin_flush_helpers_persist_immediately', async () => {
    const h = createOwnedGamesHarness()
    h.fetchQueue.push(games(1))
    await h.service.syncAll(true)
    expect(await h.service.forgetAndFlush(OWNED_SID)).toBe(true)
    const again = new InMemoryOwnedGamesStore(h.store.snapshot())
    await again.load()
    expect(again.players).toEqual(new Map())
    h.service.players.set('x', newOwnedPlayerState())
    expect(await h.service.pruneOrphans()).toEqual(['x'])
    await again.load()
    expect(again.players).toEqual(new Map())
    h.service.players.set('y', newOwnedPlayerState())
    await h.service.clearAndFlush()
    await again.load()
    expect(again.players).toEqual(new Map())
  })

  it('test_retries_only_failed_targets_and_stops_after_five_failures', async () => {
    const h = createOwnedGamesHarness()
    h.state.groupSteamIds.set('222', [OWNED_SID])
    h.state.runningGroups.add('222')
    h.fetchQueue.push(games(1), games(1, 2))
    await h.service.syncAll(true)
    h.setSender(async (groupId, items) => {
      h.sent.push({ groupId, notifications: items })
      return groupId === '222' ? items : []
    })
    await h.service.syncAll()
    const failedTarget = h.service.players.get(OWNED_SID)!.pending[0]!.deliveries[0]!
    expect(failedTarget.groupId).toBe('222')
    h.setSender(null)
    h.setSendShouldFail(true)
    expect(await h.service.retryPending()).toBe(0)
    expect(await h.service.retryPending()).toBe(0)
    expect(await h.service.retryPending()).toBe(0)
    expect(await h.service.retryPending()).toBe(0)
    expect(await h.service.retryPending()).toBe(0)
    expect(await h.service.retryPending()).toBe(0)
    expect(h.service.players.get(OWNED_SID)!.pending).toEqual([])
  })
})
