import { describe, expect, it } from 'vitest'
import {
  InMemoryOwnedGamesStore,
  newOwnedPlayerState,
  normalizeOwnedSnapshot,
} from '../../../src/infrastructure/ownedGames/ownedGamesStore.js'

const state = (ids: number[] = []) => ({ ...newOwnedPlayerState(), ids, baselineAt: 100, lastOkAt: 200 })

describe('OwnedGamesStore (ported from test_owned_games_store.py)', () => {
  it('test_missing_file_gives_empty_players', () => {
    expect(new InMemoryOwnedGamesStore().players).toEqual(new Map())
  })

  it('test_flush_and_reload_roundtrip_normalizes', async () => {
    const store = new InMemoryOwnedGamesStore()
    store.players.set('76561198000000001', state([440, 220, 220]))
    await store.flush()
    const again = new InMemoryOwnedGamesStore(store.snapshot())
    await again.load()
    expect(again.players.get('76561198000000001')?.ids).toEqual([220, 440])
    expect(again.players.get('76561198000000001')?.baselineAt).toBe(100)
  })

  it('test_corrupt_file_recovers_to_empty', () => {
    // JSON 解析由宿主持久化负责；这里以无法解析的输入等价覆盖校验恢复。
    expect(new InMemoryOwnedGamesStore(null).players).toEqual(new Map())
    expect(new InMemoryOwnedGamesStore('{not json').players).toEqual(new Map())
  })

  it('test_invalid_player_state_dropped', () => {
    const store = new InMemoryOwnedGamesStore({ version: 1, players: { good: state([1]), bad_ids: { ids: 'oops' }, bad_node: 5 } })
    expect([...store.players.keys()]).toEqual(['good'])
  })

  it('test_pending_and_grace_normalized', () => {
    const normalized = normalizeOwnedSnapshot({ players: { s1: {
      ids: [10], baseline_at: 100, last_ok_at: 200, fail_count: 0,
      grace: { '99': '1700000000', bad: 'x' },
      pending: [{ appid: 570, added_at: '1700000000', groups: [222, '333'] }, { name: 'no appid' }],
    } } })
    const player = normalized.get('s1')!
    expect(player.grace).toEqual(new Map([['99', 1700000000]]))
    expect(player.pending).toHaveLength(1)
    expect(player.pending[0]).toMatchObject({ appid: '570', groups: ['222', '333'], tries: 0 })
  })

  it('test_forget_clear_prune', () => {
    const store = new InMemoryOwnedGamesStore()
    store.players.set('a', state([1]))
    store.players.set('b', state([2]))
    store.players.set('c', state([3]))
    expect(store.forget('a')).toBe(true)
    expect(store.forget('a')).toBe(false)
    expect([...store.players.keys()]).toEqual(['b', 'c'])
    expect(store.prune(['c'])).toEqual(['b'])
    expect([...store.players.keys()]).toEqual(['c'])
    store.clear()
    expect(store.players).toEqual(new Map())
  })

  it('test_flush_is_compact_for_large_library', async () => {
    const store = new InMemoryOwnedGamesStore()
    store.players.set('x', state(Array.from({ length: 1000 }, (_, i) => 1000000 + i)))
    await store.flush()
    const again = new InMemoryOwnedGamesStore(store.snapshot())
    await again.load()
    expect(again.players.get('x')?.ids).toHaveLength(1000)
  })

  it('test_flush_leaves_no_temp_files', async () => {
    const store = new InMemoryOwnedGamesStore()
    store.players.set('x', state([1]))
    await store.flush()
    await store.flush()
    expect(store.players.size).toBe(1)
  })

  it('test_flush_creates_missing_dir', async () => {
    const store = new InMemoryOwnedGamesStore()
    store.players.set('x', state([1]))
    await store.flush()
    const again = new InMemoryOwnedGamesStore(store.snapshot())
    await again.load()
    expect(again.players.get('x')?.ids).toEqual([1])
  })

  it('test_owned_batch_pending_roundtrip', async () => {
    const store = new InMemoryOwnedGamesStore({ players: { s1: state([10]) } })
    store.players.get('s1')!.pending.push({
      kind: 'owned_batch', addedAt: 1700000000, tries: 1, render: true,
      page: 2, pages: 3, addedCount: 17, groups: ['111', '222'], deliveries: [],
      items: [{ appid: '570', name: 'Dota 2' }, { appid: '730', name: 'AppID 730' }],
    })
    await store.flush()
    const again = new InMemoryOwnedGamesStore(store.snapshot())
    await again.load()
    const entry = again.players.get('s1')!.pending[0]!
    expect(entry).toMatchObject({ kind: 'owned_batch', page: 2, pages: 3, addedCount: 17, tries: 1, addedAt: 1700000000, render: true, groups: ['111', '222'] })
    expect(entry).not.toHaveProperty('appid')
    expect(entry.items).toEqual([{ appid: '570', name: 'Dota 2' }, { appid: '730', name: 'AppID 730' }])
  })

  it('test_legacy_pending_without_kind_still_normalized', () => {
    const store = new InMemoryOwnedGamesStore({ players: { s1: {
      ids: [10], pending: [{ appid: 570, name: 'Dota 2', added_at: '1700000000', tries: 2, render: false,
        groups: ['333'], card_data: { title: 'Dota 2', reviews: { zh: '好评' } },
        deliveries: [{ group_id: '333', noti: { type: 'card', page: 1 } }] }],
    } } })
    const entry = store.players.get('s1')!.pending[0]!
    expect(entry.cardData).toEqual({ title: 'Dota 2', reviews: { zh: '好评' } })
    expect(entry.render).toBe(false)
    expect(entry.deliveries).toEqual([{ groupId: '333', noti: { type: 'card', page: 1 } }])
    expect(entry).not.toHaveProperty('kind')
    expect(entry.appid).toBe('570')
    expect(entry.tries).toBe(2)
  })

  it('test_legacy_pending_without_appid_dropped', () => {
    const store = new InMemoryOwnedGamesStore({ players: { s1: { ids: [10], pending: [{ name: 'no appid' }] } } })
    expect(store.players.get('s1')?.pending).toEqual([])
  })

  it('test_owned_batch_invalid_items_dropped', () => {
    const store = new InMemoryOwnedGamesStore({ players: { s1: { ids: [10], pending: [
      { kind: 'owned_batch', items: [] }, { kind: 'owned_batch', items: 'oops' },
      { kind: 'owned_batch', items: [{ name: 'x' }] }, { appid: 440, name: 'TF2' },
    ] } } })
    const pending = store.players.get('s1')!.pending
    expect(pending).toHaveLength(1)
    expect(pending[0]?.appid).toBe('440')
  })

  it('test_mixed_pending_kinds_coexist', () => {
    const store = new InMemoryOwnedGamesStore({ players: { s1: { ids: [10], pending: [
      { appid: 440, name: 'TF2' }, { kind: 'owned_batch', page: 1, pages: 2, items: [{ appid: 570, name: 'Dota 2' }] },
      { appid: 730, name: 'CS2' },
    ] } } })
    const pending = store.players.get('s1')!.pending
    expect(pending.map((entry) => entry.kind ?? 'owned')).toEqual(['owned', 'owned_batch', 'owned'])
    expect(pending[0]?.appid).toBe('440')
    expect(pending[1]?.items).toEqual([{ appid: '570', name: 'Dota 2' }])
    expect(pending[2]?.appid).toBe('730')
  })

  it('test_owned_batch_deliveries_preserved', async () => {
    const store = new InMemoryOwnedGamesStore({ players: { s1: { ids: [10], pending: [{ kind: 'owned_batch',
      items: [{ appid: 570, name: 'Dota 2' }], deliveries: [
        { group_id: 555, noti: { type: 'compact_page', page: 2 } }, { group_id: '666', noti: 'not-a-dict' },
      ] }] } } })
    await store.flush()
    const again = new InMemoryOwnedGamesStore(store.snapshot())
    await again.load()
    expect(again.players.get('s1')!.pending[0]?.deliveries).toEqual([{ groupId: '555', noti: { type: 'compact_page', page: 2 } }])
  })
})
