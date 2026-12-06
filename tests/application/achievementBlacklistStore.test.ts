import { describe, expect, it } from 'vitest'
import {
  AchievementBlacklistStore,
  InMemoryAchievementBlacklistRepository,
  REASON_FETCH_FAILED,
  REASON_MANUAL,
  SOURCE_AUTO,
  SOURCE_MANUAL,
} from '../../src/application/achievements/blacklistStore.js'
import { createFakeClock } from '../helpers/harness.js'

function createStore() {
  const repository = new InMemoryAchievementBlacklistRepository()
  const { clock } = createFakeClock()
  clock.nowSeconds = () => 1_760_000_000
  const store = new AchievementBlacklistStore({ repository, clock, logger: { warn() {}, info() {} } })
  return { store, repository }
}

describe('AchievementBlacklistStore v2 (ported from test_achievement_blacklist_store.py)', () => {
  it('test_missing_file_is_empty', async () => {
    const { store, repository } = createStore()
    await store.load()
    expect(store.items()).toEqual([])
    expect(await repository.load()).toEqual([])
  })

  it('test_add_new_persists_metadata', async () => {
    const { store, repository } = createStore()
    expect(store.add('730', { reason: REASON_MANUAL, gameName: 'CS2', source: SOURCE_MANUAL })).toBe(true)
    await store.save()
    const record = (await repository.load())[0]!
    expect(record.appid).toBe('730')
    expect(record.gameName).toBe('CS2')
    expect(record.reason).toBe(REASON_MANUAL)
    expect(record.source).toBe(SOURCE_MANUAL)
    expect(record.addedAt).toBeGreaterThan(0)
  })

  it('drains automatic writes before shutdown', async () => {
    const { store, repository } = createStore()
    store.add('730', { reason: REASON_FETCH_FAILED, source: SOURCE_AUTO })
    await store.whenIdle()
    expect((await repository.load())[0]!.appid).toBe('730')
  })

  it('test_add_is_idempotent_keeps_first_time', () => {
    const { store } = createStore()
    store.add('730', { reason: REASON_FETCH_FAILED, gameName: 'CS2', source: SOURCE_AUTO })
    const first = store.items()[0]![1].addedAt
    expect(store.add('730', { reason: REASON_FETCH_FAILED, gameName: 'CS2', source: SOURCE_AUTO })).toBe(false)
    expect(store.items()[0]![1].addedAt).toBe(first)
  })

  it('test_add_fills_missing_name', () => {
    const { store } = createStore()
    store.add('730', { reason: REASON_FETCH_FAILED, source: SOURCE_AUTO })
    expect(store.add('730', { reason: REASON_MANUAL, gameName: 'CS2', source: SOURCE_MANUAL })).toBe(false)
    expect(store.items()[0]![1].gameName).toBe('CS2')
  })

  it('test_manual_add_upgrades_legacy', () => {
    const { store } = createStore()
    store.add('730', { reason: 'legacy', source: 'legacy', addedAt: 0 })
    store.add('730', { reason: REASON_MANUAL, source: SOURCE_MANUAL })
    const entry = store.items()[0]![1]
    expect(entry.source).toBe(SOURCE_MANUAL)
    expect(entry.reason).toBe(REASON_MANUAL)
    expect(entry.addedAt).toBe(0)
  })

  it('test_invalid_appid_rejected', () => {
    const { store } = createStore()
    for (const token of ['', 'abc', '0', '76561198099315021', null]) {
      expect(store.add(token, { reason: REASON_MANUAL })).toBe(false)
    }
  })

  it('test_remove_returns_removed_and_missing', () => {
    const { store } = createStore()
    store.add('730')
    store.add('570')
    expect(store.remove(['730', '999'])).toEqual({ removed: ['730'], missing: ['999'] })
    expect([...store.appidSet()]).toEqual(['570'])
  })

  it('test_remove_all_missing_does_not_write', async () => {
    const { store, repository } = createStore()
    store.add('730')
    await store.save()
    const before = await repository.load()
    expect(store.remove(['999'])).toEqual({ removed: [], missing: ['999'] })
    expect(await repository.load()).toEqual(before)
  })

  it('test_clear_returns_count', async () => {
    const { store, repository } = createStore()
    store.add('730')
    store.add('570')
    expect(store.clear()).toBe(2)
    await store.save()
    expect(await repository.load()).toEqual([])
  })

  it('test_v2_roundtrip_preserves_manual', async () => {
    const { store, repository } = createStore()
    store.add('730', { reason: REASON_MANUAL, gameName: 'CS2', source: SOURCE_MANUAL })
    const stamp = store.items()[0]![1].addedAt
    await store.save()

    const reloaded = new AchievementBlacklistStore({ repository, clock: createFakeClock().clock, logger: { warn() {}, info() {} } })
    await reloaded.load()
    const entry = reloaded.items()[0]![1]
    expect(entry.gameName).toBe('CS2')
    expect(entry.source).toBe(SOURCE_MANUAL)
    expect(entry.addedAt).toBe(stamp)
  })

  it('test_items_sorted_by_added_at_desc', () => {
    const { store } = createStore()
    store.add('730', { reason: REASON_MANUAL, addedAt: 100 })
    store.add('570', { reason: REASON_MANUAL, addedAt: 300 })
    store.add('999', { reason: 'legacy', addedAt: 0 })
    expect(store.items().map(([appid]) => appid)).toEqual(['570', '730', '999'])
  })

  it('backfills and updates names without overwriting existing ones', () => {
    const { store } = createStore()
    store.add('730')
    store.add('570', { gameName: 'Dota' })
    expect(store.backfillNames((appid) => (appid === '730' ? 'CS2' : 'Other'))).toBe(1)
    expect(store.nameOf('730')).toBe('CS2')
    expect(store.updateNames({ 730: 'Ignored', 999: 'New' })).toBe(0)
    expect(store.nameOf('invalid')).toBe('')
  })
})
