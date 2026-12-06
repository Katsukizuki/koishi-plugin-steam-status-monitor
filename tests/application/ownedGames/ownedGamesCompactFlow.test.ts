import { describe, expect, it, vi } from 'vitest'
import { BATCH_KIND, paginateCompactEntries } from '../../../src/application/ownedGames/ownedGamesService.js'
import { InMemoryOwnedGamesStore } from '../../../src/infrastructure/ownedGames/ownedGamesStore.js'
import { OWNED_SID, createOwnedGamesHarness, games } from './ownedGamesHarness.js'

describe('PaginateTests (ported from test_owned_games_compact_flow.py)', () => {
  it('test_splits_into_pages', () => {
    expect(paginateCompactEntries(Array.from({ length: 17 }, (_, i) => i), 8).map((chunk) => chunk.length)).toEqual([8, 8, 1])
  })
  it('test_empty_returns_single_empty_page', () => expect(paginateCompactEntries([], 8)).toEqual([[]]))
  it('test_page_size_is_clamped', () => {
    expect(paginateCompactEntries(Array.from({ length: 30 }, (_, i) => i), 999).map((chunk) => chunk.length)).toEqual([20, 10])
    expect(paginateCompactEntries(Array.from({ length: 5 }, (_, i) => i), 0)[0]).toHaveLength(5)
  })
  it('test_max_pages_truncates', () => expect(paginateCompactEntries(Array.from({ length: 10 }, (_, i) => i), 2, 2)).toHaveLength(2))
})

describe('CompactFlowTests (ported from test_owned_games_compact_flow.py)', () => {
  it('test_compact_never_enriches_card', async () => {
    const h = createOwnedGamesHarness({ ownedGamesNotifyStyle: 'compact' })
    const buildCard = vi.fn()
    Object.assign(h.service, { priceQuery: { buildCard } })
    const enrich = vi.spyOn(h.service as unknown as { enrichCard: () => Promise<null> }, 'enrichCard')
    h.fetchQueue.push(games(1), games(1, 2, 3))
    await h.service.syncAll(true)
    await h.service.syncAll()
    expect(enrich).not.toHaveBeenCalled()
    expect(buildCard).not.toHaveBeenCalled()
  })

  it('test_compact_paginates_and_shares_added_at', async () => {
    const h = createOwnedGamesHarness({ ownedGamesNotifyStyle: 'compact', ownedGamesCompactPageSize: 8 })
    h.fetchQueue.push(games(1), games(...Array.from({ length: 18 }, (_, i) => i + 1)))
    await h.service.syncAll(true)
    await h.service.syncAll()
    const notis = h.sentNotifications()
    expect(notis).toHaveLength(3)
    expect(notis.map((noti) => (noti.items as unknown[]).length)).toEqual([8, 8, 1])
    expect(new Set(notis.map((noti) => noti.pages))).toEqual(new Set([3]))
    expect(new Set(notis.map((noti) => noti.addedAt)).size).toBe(1)
    expect(new Set(notis.map((noti) => noti.addedCount))).toEqual(new Set([17]))
  })

  it('test_compact_noti_shape', async () => {
    const h = createOwnedGamesHarness({ ownedGamesNotifyStyle: 'compact' })
    h.fetchQueue.push(games(1), games(1, 570))
    await h.service.syncAll(true)
    await h.service.syncAll()
    const noti = h.sentNotifications()[0]!
    expect(noti.type).toBe(BATCH_KIND)
    expect(noti.page).toBe(1)
    expect(noti.pages).toBe(1)
    expect(noti.render).toBe(true)
    expect(noti).not.toHaveProperty('gameid')
    expect((noti.items as { appid: string }[])[0]!.appid).toBe('570')
  })

  it('test_compact_ignores_max_per_notify', async () => {
    const h = createOwnedGamesHarness({ ownedGamesNotifyStyle: 'compact', ownedGamesMaxPerNotify: 1, ownedGamesCompactPageSize: 5 })
    h.fetchQueue.push(games(1), games(1, 2, 3, 4, 5, 6))
    await h.service.syncAll(true)
    await h.service.syncAll()
    expect(h.sentNotifications()).toHaveLength(1)
    expect((h.sentNotifications()[0]!.items as unknown[]).length).toBe(5)
  })

  it('test_compact_max_pages_drops_extra_but_keeps_recent', async () => {
    const h = createOwnedGamesHarness({ ownedGamesNotifyStyle: 'compact', ownedGamesCompactPageSize: 2, ownedGamesCompactMaxPages: 2 })
    h.fetchQueue.push(games(1), games(...Array.from({ length: 11 }, (_, i) => i + 1)))
    await h.service.syncAll(true)
    await h.service.syncAll()
    expect(h.sentNotifications()).toHaveLength(2)
    expect(h.service.players.get(OWNED_SID)!.recent).toHaveLength(10)
  })

  it('test_compact_failed_page_only_retries_that_page', async () => {
    const h = createOwnedGamesHarness({ ownedGamesNotifyStyle: 'compact', ownedGamesCompactPageSize: 2 })
    h.fetchQueue.push(games(1), games(...Array.from({ length: 6 }, (_, i) => i + 1)))
    await h.service.syncAll(true)
    h.setSender(async (groupId, items) => {
      h.sent.push({ groupId, notifications: items })
      return items[0]!.page === 2 ? items : []
    })
    await h.service.syncAll()
    const pending = h.service.players.get(OWNED_SID)!.pending
    expect(pending).toHaveLength(1)
    expect(pending[0]!.page).toBe(2)
    h.setSender(null)
    expect(await h.service.retryPending()).toBe(1)
    expect(h.service.players.get(OWNED_SID)!.pending).toEqual([])
  })

  it('test_compact_pages_agree_on_totals', async () => {
    const h = createOwnedGamesHarness({ ownedGamesNotifyStyle: 'compact', ownedGamesCompactPageSize: 2, ownedGamesCompactMaxPages: 2 })
    h.fetchQueue.push(games(1), games(...Array.from({ length: 11 }, (_, i) => i + 1)))
    await h.service.syncAll(true)
    await h.service.syncAll()
    const notis = h.sentNotifications()
    expect(notis).toHaveLength(2)
    expect(new Set(notis.map((noti) => noti.pages))).toEqual(new Set([5]))
    expect(new Set(notis.map((noti) => noti.addedCount))).toEqual(new Set([10]))
    expect(new Set(notis.map((noti) => noti.shownCount))).toEqual(new Set([4]))
    expect(new Set(notis.map((noti) => noti.pageSize))).toEqual(new Set([2]))
  })

  it('test_batch_noti_carries_page_size_for_numbering', async () => {
    const h = createOwnedGamesHarness({ ownedGamesNotifyStyle: 'compact', ownedGamesCompactPageSize: 8 })
    h.fetchQueue.push(games(1), games(...Array.from({ length: 18 }, (_, i) => i + 1)))
    await h.service.syncAll(true)
    await h.service.syncAll()
    for (const noti of h.sentNotifications()) expect(noti.pageSize).toBe(8)
  })

  it('test_batch_page_size_survives_persistence', async () => {
    const h = createOwnedGamesHarness({ ownedGamesNotifyStyle: 'compact', ownedGamesCompactPageSize: 3 })
    h.fetchQueue.push(games(1), games(...Array.from({ length: 8 }, (_, i) => i + 1)))
    await h.service.syncAll(true)
    h.setSendShouldFail(true)
    await h.service.syncAll()
    await h.store.flush()
    const reloaded = new InMemoryOwnedGamesStore(h.store.snapshot())
    await reloaded.load()
    const pending = reloaded.players.get(OWNED_SID)!.pending
    expect(pending.length).toBeGreaterThan(0)
    for (const item of pending) {
      expect(item.kind).toBe('owned_batch')
      expect(item.pageSize).toBeGreaterThan(0)
      expect(item.pages).toBeGreaterThan(0)
    }
  })

  it('test_detailed_style_keeps_render_flag_semantics', async () => {
    const h = createOwnedGamesHarness({ ownedGamesNotifyStyle: 'detailed', ownedGamesMaxPerNotify: 1 })
    h.fetchQueue.push(games(1), games(1, 2, 3))
    await h.service.syncAll(true)
    await h.service.syncAll()
    const notis = h.sentNotifications()
    expect(notis[0]!.type).toBe('owned')
    expect(notis.map((noti) => noti.render)).toEqual([true, false])
  })

  it('test_invalid_style_falls_back_to_auto', () => {
    expect(createOwnedGamesHarness({ ownedGamesNotifyStyle: 'compactt' }).service.style()).toBe('auto')
  })

  it('test_auto_style_threshold_behaviour', () => {
    const h = createOwnedGamesHarness()
    expect(h.service.style()).toBe('auto')
    expect(h.service.effectiveStyle(1)).toBe('detailed')
    expect(h.service.effectiveStyle(2)).toBe('detailed')
    expect(h.service.effectiveStyle(3)).toBe('compact')
    expect(h.service.effectiveStyle(10)).toBe('compact')
  })

  it('test_auto_threshold_is_configurable', () => {
    const h = createOwnedGamesHarness({ ownedGamesAutoCompactThreshold: 5 })
    expect(h.service.effectiveStyle(4)).toBe('detailed')
    expect(h.service.effectiveStyle(5)).toBe('compact')
  })

  it('test_auto_threshold_out_of_range_is_clamped', () => {
    const h = createOwnedGamesHarness({ ownedGamesAutoCompactThreshold: 999 })
    expect(h.service.autoThreshold()).toBe(20)
    h.settings.ownedGamesAutoCompactThreshold = 'abc'
    expect(h.service.autoThreshold()).toBe(3)
  })

  it('test_explicit_styles_ignore_threshold', () => {
    const h = createOwnedGamesHarness({ ownedGamesNotifyStyle: 'detailed' })
    expect(h.service.effectiveStyle(50)).toBe('detailed')
    h.settings.ownedGamesNotifyStyle = 'compact'
    expect(h.service.effectiveStyle(1)).toBe('compact')
  })

  it('test_auto_picks_compact_for_three_games', async () => {
    const h = createOwnedGamesHarness()
    h.fetchQueue.push(games(1), games(1, 2, 3, 4))
    await h.service.syncAll(true)
    await h.service.syncAll()
    const notis = h.sentNotifications()
    expect(notis).toHaveLength(1)
    expect(notis[0]!.type).toBe(BATCH_KIND)
    expect(notis[0]!.items).toHaveLength(3)
  })

  it('test_auto_keeps_detailed_for_two_games', async () => {
    const h = createOwnedGamesHarness()
    h.fetchQueue.push(games(1), games(1, 2, 3))
    await h.service.syncAll(true)
    await h.service.syncAll()
    expect(h.sentNotifications()).toHaveLength(2)
    expect(new Set(h.sentNotifications().map((noti) => noti.type))).toEqual(new Set(['owned']))
  })
})
