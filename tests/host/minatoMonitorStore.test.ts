import { describe, expect, it } from 'vitest'
import type { Database } from '@cordisjs/plugin-database'
import { MinatoMonitorStore } from '../../src/host/storage/minatoMonitorStore.js'
import { registerMonitorModels } from '../../src/host/storage/registerModels.js'
import { MinatoOwnedGamesStore } from '../../src/host/storage/minatoOwnedGamesStore.js'
import { MinatoAchievementBlacklistRepository } from '../../src/host/storage/minatoAchievementBlacklistRepository.js'
import { AchievementBlacklistStore } from '../../src/application/achievements/blacklistStore.js'
import { newOwnedPlayerState } from '../../src/infrastructure/ownedGames/ownedGamesStore.js'
import { createFakeClock } from '../helpers/harness.js'
import { createHostRuntime } from '../../src/host/createHostRuntime.js'
import { DEFAULT_CONFIG } from '../../src/config.js'
import type { Context } from 'cordis'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAbortError } from '../../src/application/ports/clock.js'
import type { PlayerSnapshot } from '../../src/domain/types.js'

export class FakeDatabase {
  readonly tables = new Map<string, Map<string, Record<string, unknown>>>()
  readonly definitions = new Map<string, { fields: Record<string, unknown>; config: { primary?: unknown } }>()

  extend(name: string, fields: Record<string, unknown>, config: { primary?: unknown } = {}): void {
    this.definitions.set(name, { fields, config })
    this.tables.set(name, new Map())
  }

  private matches(row: Record<string, unknown>, query: Record<string, unknown>): boolean {
    return Object.entries(query).every(([key, value]) => row[key] === value)
  }

  async get(name: string, query: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    return [...(this.tables.get(name)?.values() ?? [])].filter((row) => this.matches(row, query)).map((row) => ({ ...row }))
  }

  async create(name: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    const table = this.tables.get(name)!
    const primary = this.definitions.get(name)!.config.primary
    const fields = Array.isArray(primary) ? primary as string[] : [primary as string]
    const key = fields.map((field) => String(data[field])).join('\u0000')
    const row = { ...data }
    table.set(key, row)
    return { ...row }
  }

  async upsert(name: string, rows: Record<string, unknown>[], keys: string | string[]): Promise<unknown> {
    for (const row of rows) {
      const query = Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((key) => [key, row[key]]))
      const existing = (await this.get(name, query))[0]
      if (existing) {
        const primary = this.definitions.get(name)!.config.primary
        const fields = Array.isArray(primary) ? primary as string[] : [primary as string]
        const id = fields.map((field) => String(existing[field])).join('\u0000')
        this.tables.get(name)!.set(id, { ...existing, ...row })
      } else await this.create(name, row)
    }
    return {}
  }

  async set(name: string, query: Record<string, unknown>, update: Record<string, unknown>): Promise<unknown> {
    for (const row of this.tables.get(name)?.values() ?? []) {
      if (this.matches(row, query)) Object.assign(row, update)
    }
    return {}
  }

  async remove(name: string, query: Record<string, unknown>): Promise<unknown> {
    const table = this.tables.get(name)!
    for (const [key, row] of table) if (this.matches(row, query)) table.delete(key)
    return {}
  }
}

const target = { platform: 'test', selfId: 'bot', channelId: '123', guildId: null }
const status: PlayerSnapshot = {
  steamid: 's1', personastate: 1, gameid: '730', gameextrainfo: 'CS2', name: '玩家',
}

function createStore() {
  const database = new FakeDatabase()
  registerMonitorModels(database as unknown as Database)
  const store = new MinatoMonitorStore(database as unknown as Database)
  return { store, database }
}

describe('MinatoMonitorStore', () => {
  it('registers all twelve tables with primary keys', () => {
    const { database } = createStore()
    expect(database.definitions.size).toBe(12)
    expect([...database.definitions.values()].every((definition) => Boolean(definition.config.primary))).toBe(true)
  })

  it('round-trips groups, routes, targets, switches, and bindings', async () => {
    const { store } = createStore()
    await store.saveGroups(new Map([['123', ['s1', 's2']], ['456', ['s3']]]))
    await store.saveNotifyTargets(new Map([['123', target], ['456', { ...target, channelId: '456' }]]))
    await store.savePushGroups(new Map([['s1', ['456']]]))
    await store.saveSwitches(new Map([['123', false]]), new Map([['123', true]]))
    await store.saveBindings(new Map([
      ['test:u1', { sid: 's1', nickname: '*' }],
      ['__remark:s1', { sid: 's1', nickname: '备注' }],
    ]))
    const loaded = await store.load()
    expect(loaded.groups.get('123')).toEqual(['s1', 's2'])
    expect(loaded.pushGroups.get('s1')).toEqual(['456'])
    expect(loaded.notifyTargets.get('123')).toEqual(target)
    expect(loaded.monitorEnabled.get('123')).toBe(false)
    expect(loaded.bindings.get('test:u1')).toEqual({ sid: 's1', nickname: '*' })
    expect(loaded.bindings.get('__remark:s1')).toEqual({ sid: 's1', nickname: '备注' })
  })

  it('round-trips per-player state, quit times, sessions, and presence', async () => {
    const { store } = createStore()
    await store.saveGroups(new Map([['123', ['s1']]]))
    await store.savePlayerState('123', {
      states: new Map([['s1', status]]), quitTimes: new Map([['s1', new Map([['730', 100]])]]),
      recentGames: ['730', '570'], updatedAt: 1_760_000_000_000,
    })
    await store.saveSessions(new Map([['123', new Map([['s1', {
      sid: 's1', gameid: '730', startedAt: 100, state: 'playing', groupId: '123',
      exitDeadline: null, exitedAt: null, closedAt: null, playerName: '玩家', gameName: 'CS2', avatarUrl: null,
    }]])]]))
    await store.savePresence(new Map([['s1', 90]]), new Map([['s2', {
      detectedAt: 100, deadline: 280, lastSeenOfflineAt: 100, onlineSince: 90,
      onlineMinutes: 5, name: '玩家2', avatarUrl: null,
    }]]))
    const loaded = await store.load()
    expect(loaded.playerStates.get('123')!.states.get('s1')).toEqual(status)
    expect(loaded.playerStates.get('123')!.quitTimes.get('s1')!.get('730')).toBe(100)
    expect(loaded.playerStates.get('123')!.recentGames).toEqual(['730', '570'])
    expect(loaded.sessions.get('123')!.get('s1')!.gameid).toBe('730')
    expect(loaded.presence.onlineSince.get('s1')).toBe(90)
    expect(loaded.presence.pending.get('s2')!.deadline).toBe(280)
  })

  it('round-trips settings, rank push, and ranking ledger rows', async () => {
    const { store } = createStore()
    await store.saveSettings(new Map<string, unknown>([['enableGameStartNotify', false], ['fixedPollInterval', 600]]))
    await store.saveRankPush(['123'], true)
    await store.saveRanking(
      { '2026-12-05': { s1: { '730': { name: 'CS2', minutes: 65 } } } },
      { s1: [{ sessionId: 'a', gameid: '730', gameName: 'CS2', startTime: 1, endTime: 2, durationMin: 2.05, date: '2026-12-05', groupId: '123' }] },
    )
    const loaded = await store.load()
    expect(loaded.settings.get('enableGameStartNotify')).toBe(false)
    expect(loaded.settings.get('fixedPollInterval')).toBe(600)
    expect(loaded.rankPush).toEqual({ groups: ['123'], all: true })
    expect(loaded.ranking.playRecords).toEqual({ '2026-12-05': { s1: { '730': { name: 'CS2', minutes: 65 } } } })
    expect(loaded.ranking.sessionRecords).toMatchObject({ s1: [{ gameid: '730', durationMin: 2.05 }] })
  })

  it('preserves push routes and switches when rewriting primary groups', async () => {
    const { store } = createStore()
    await store.saveGroups(new Map([['123', ['s1']], ['456', ['s2']]]))
    await store.savePushGroups(new Map([['s1', ['456']]]))
    await store.saveSwitches(new Map([['123', false]]), new Map([['123', false]]))
    await store.saveGroups(new Map([['123', ['s1', 's3']], ['456', ['s2']]]))
    await store.saveNotifyTargets(new Map([['123', target]]))
    const loaded = await store.load()
    expect(loaded.groups.get('123')).toEqual(['s1', 's3'])
    expect(loaded.pushGroups.get('s1')).toEqual(['456'])
    expect(loaded.monitorEnabled.get('123')).toBe(false)
    expect(loaded.achievementEnabled.get('123')).toBe(false)
    await store.saveGroups(new Map([['123', ['s1', 's3']]]))
    const removed = await store.load()
    expect(removed.groups.has('456')).toBe(false)
    expect(removed.pushGroups.get('s1')).toBeUndefined()
  })

  it('round-trips owned-games snapshots through the shared validator', async () => {
    const { database } = createStore()
    const store = new MinatoOwnedGamesStore(database as unknown as Database)
    const state = newOwnedPlayerState()
    state.ids = [730, 570]
    state.baselineAt = 100
    state.lastOkAt = 200
    state.grace.set('730', 150)
    state.pending.push({ appid: '570', name: 'Dota', addedAt: 200, tries: 1, render: true, groups: ['123'], deliveries: [] })
    state.recent.push({ appid: '570', name: 'Dota', addedAt: 200 })
    store.players.set('s1', state)
    await store.flush()
    const reloaded = new MinatoOwnedGamesStore(database as unknown as Database)
    await reloaded.load()
    expect(reloaded.players.get('s1')!.ids).toEqual([570, 730])
    expect(reloaded.players.get('s1')!.grace.get('730')).toBe(150)
    expect(reloaded.players.get('s1')!.pending[0]!.appid).toBe('570')
  })

  it('round-trips achievement blacklist records without losing AppID precision', async () => {
    const { database } = createStore()
    const repository = new MinatoAchievementBlacklistRepository(database as unknown as Database)
    const store = new AchievementBlacklistStore({ repository, clock: createFakeClock().clock, logger: { warn() {}, info() {} } })
    await store.load()
    store.add('4294967295', { reason: 'manual', gameName: '游戏', source: 'manual', addedAt: 123 })
    await store.save()
    const reloaded = new AchievementBlacklistStore({ repository, clock: createFakeClock().clock, logger: { warn() {}, info() {} } })
    await reloaded.load()
    expect(reloaded.items()[0]).toEqual(['4294967295', { reason: 'manual', gameName: '游戏', source: 'manual', addedAt: 123 }])
  })

  it('assembles and cleanly stops the full host runtime without network access', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'steam-host-runtime-'))
    try {
      const database = new FakeDatabase()
      const timers: (() => void)[] = []
      const ctx = {
        basePath: directory,
        database,
        bots: [],
        get: () => undefined,
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        setTimeout: (_callback: () => void, _delay: number) => {
          const cancel = () => {}
          timers.push(cancel)
          return cancel
        },
        setInterval: () => () => {},
      } as unknown as Context
      const clock = {
        nowSeconds: () => 1_760_000_000,
        nowMs: () => 1_760_000_000_000,
        monotonicMs: () => 1_760_000_000_000,
        nowDate: () => new Date(1_760_000_000_000),
        sleep: (_ms: number, signal?: AbortSignal) => new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) return reject(createAbortError(signal.reason))
          signal?.addEventListener('abort', () => reject(createAbortError(signal.reason)), { once: true })
        }),
      }
      const host = createHostRuntime({
        ctx,
        config: { ...DEFAULT_CONFIG, steamApiKey: 'key', fontDownloadEnabled: false, enableOwnedGamesNotify: true },
        version: 'test',
        clock,
      })
      await host.start()
      expect(host.runtime.engine.isRunning).toBe(true)
      expect(host.achievementTracker).toBeInstanceOf(Object)
      expect(database.definitions.size).toBe(12)
      await host.stop()
      expect(host.runtime.engine.isRunning).toBe(false)
      expect(timers).toHaveLength(1)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
