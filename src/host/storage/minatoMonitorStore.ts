/** Minato 实现的 MonitorStore：应用层 Map 是事实来源，保存时按表整体替换或 upsert。 */
import type { Database } from '@cordisjs/plugin-database'
import type { NotifyTarget } from '../../domain/notifyTarget.js'
import { pyStr } from '../../domain/pyCompat.js'
import type {
  GroupPlayerState, MonitorStore, PendingOffline, PlayerBinding, SessionDump, SessionDumpEntry, StoredSnapshot,
} from '../../application/ports/store.js'
import { emptySnapshot } from '../../application/ports/store.js'
import type { SteamMonitorSessionRecord } from './models.js'

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
const asObject = (value: unknown): Record<string, unknown> => record(value)
const text = (value: unknown): string => pyStr(value ?? '')
const mutable = <K, V>(map: ReadonlyMap<K, V>): Map<K, V> => map as Map<K, V>

export class MinatoMonitorStore implements MonitorStore {
  constructor(private readonly database: Database) {}

  private async transaction(action: (database: Database) => Promise<void>): Promise<void> {
    if (typeof this.database.withTransaction === 'function') await this.database.withTransaction(action)
    else await action(this.database)
  }

  async load(): Promise<StoredSnapshot> {
    const snapshot = emptySnapshot()
    const groups = await this.database.get('steam_monitor_group', {})
    const players = await this.database.get('steam_monitor_player', {})
    const bindings = await this.database.get('steam_monitor_binding', {})
    const states = await this.database.get('steam_monitor_player_state', {})
    const sessions = await this.database.get('steam_monitor_session', {})
    const presence = await this.database.get('steam_monitor_presence', {})
    const settings = await this.database.get('steam_monitor_setting', {})
    const rankPush = await this.database.get('steam_monitor_rank_push', {})
    const playDaily = await this.database.get('steam_monitor_play_daily', {})
    const sessionRecords = await this.database.get('steam_monitor_session_record', {})

    for (const row of groups) {
      mutable(snapshot.groups).set(row.groupId, [])
      mutable(snapshot.monitorEnabled).set(row.groupId, row.monitorOn)
      mutable(snapshot.achievementEnabled).set(row.groupId, row.achievementOn)
      if (row.channelId) {
        const target: NotifyTarget = {
          platform: row.platform, selfId: row.selfId, channelId: row.channelId,
          guildId: row.guildId || null,
        }
        mutable(snapshot.notifyTargets).set(row.groupId, target)
      }
    }
    for (const row of players) {
      if (!snapshot.groups.has(row.groupId)) continue
      if (row.role === 'route') {
        const routes = [...(snapshot.pushGroups.get(row.steamId) ?? [])]
        routes.push(row.groupId)
        mutable(snapshot.pushGroups).set(row.steamId, routes)
      } else {
        const sids = [...(snapshot.groups.get(row.groupId) ?? [])]
        sids.push(row.steamId)
        mutable(snapshot.groups).set(row.groupId, sids)
      }
    }
    for (const row of bindings) {
      const binding: PlayerBinding = { sid: row.steamId, nickname: row.nickname }
      mutable(snapshot.bindings).set(`${row.platform}:${row.userId}`, binding)
    }
    for (const row of states) {
      if (!row.steamId) continue
      const previous = snapshot.playerStates.get(row.groupId)
      const state: GroupPlayerState = previous ?? {
        states: new Map(), quitTimes: new Map(), recentGames: [], updatedAt: row.updatedAt,
      }
      ;(state.states as Map<string, unknown>).set(row.steamId, row.state)
      mutable(snapshot.playerStates).set(row.groupId, state)
    }
    for (const row of states) {
      if (row.steamId) continue
      const previous = snapshot.playerStates.get(row.groupId)
      const state: GroupPlayerState = previous ?? {
        states: new Map(), quitTimes: new Map(), recentGames: [], updatedAt: row.updatedAt,
      }
      const quitTimes = new Map<string, ReadonlyMap<string, number>>()
      for (const [sid, value] of Object.entries(record(row.quitTimes))) {
        quitTimes.set(sid, new Map(Object.entries(record(value)).map(([gameid, time]) => [gameid, Number(time)])))
      }
      mutable(snapshot.playerStates).set(row.groupId, {
        states: state.states,
        quitTimes,
        recentGames: Array.isArray(row.recentGames) ? row.recentGames.map(text) : [],
        updatedAt: row.updatedAt,
      })
    }
    for (const row of sessions) {
      const entry: SessionDumpEntry = {
        sid: row.steamId, gameid: row.gameId, startedAt: row.startedAt,
        state: row.state as SessionDumpEntry['state'], groupId: row.groupId,
        exitDeadline: row.exitDeadline ?? null, exitedAt: row.exitedAt ?? null, closedAt: row.closedAt ?? null,
        playerName: row.playerName, gameName: row.gameName, avatarUrl: row.avatarUrl ?? null,
      }
      const group = snapshot.sessions.get(row.groupId) ?? new Map<string, SessionDumpEntry>()
      group.set(row.steamId, entry)
      snapshot.sessions.set(row.groupId, group)
    }
    for (const row of presence) {
      if (row.onlineSince !== null && row.onlineSince !== undefined) mutable(snapshot.presence.onlineSince).set(row.steamId, row.onlineSince)
      if (row.pending && typeof row.pending === 'object' && Object.keys(row.pending).length) {
        mutable(snapshot.presence.pending).set(row.steamId, row.pending as unknown as PendingOffline)
      }
    }
    for (const row of settings) {
      if (row.key !== '__rankPushAll') mutable(snapshot.settings).set(row.key, row.value.value)
    }
    snapshot.rankPush = {
      groups: rankPush.filter((row) => row.enabled).map((row) => row.groupId),
      all: settings.find((row) => row.key === '__rankPushAll')?.value.value === true,
    }
    const playRecords: Record<string, Record<string, Record<string, { name: string; minutes: number }>>> = {}
    for (const row of playDaily) {
      ;(playRecords[row.day] ??= {})[row.steamId] ??= {}
      playRecords[row.day]![row.steamId]![row.gameId] = { name: row.name, minutes: row.minutes }
    }
    const sessionRecordsJson: Record<string, Record<string, unknown>[]> = {}
    for (const row of sessionRecords) {
      ;(sessionRecordsJson[row.steamId] ??= []).push({
        sessionId: row.sessionId, gameid: row.gameId, gameName: row.gameName,
        startTime: row.startedAt, endTime: row.endedAt, durationMin: row.duration,
        date: row.day, groupId: row.groupId,
      })
    }
    snapshot.ranking = { playRecords, sessionRecords: sessionRecordsJson }
    return snapshot
  }

  async saveGroups(groups: ReadonlyMap<string, readonly string[]>): Promise<void> {
    const existing = new Map((await this.database.get('steam_monitor_group', {})).map((row) => [row.groupId, row]))
    for (const groupId of existing.keys()) {
      if (groups.has(groupId)) continue
      await this.database.remove('steam_monitor_group', { groupId })
      await this.database.remove('steam_monitor_player', { groupId })
      await this.database.remove('steam_monitor_player_state', { groupId })
      await this.database.remove('steam_monitor_session', { groupId })
    }
    for (const [groupId, sids] of groups) {
      const previous = existing.get(groupId)
      await this.database.upsert('steam_monitor_group', [{
        groupId, platform: previous?.platform ?? '', selfId: previous?.selfId ?? '',
        channelId: previous?.channelId ?? '', guildId: previous?.guildId ?? null,
        monitorOn: previous?.monitorOn ?? true, achievementOn: previous?.achievementOn ?? true,
      }], 'groupId')
      await this.database.remove('steam_monitor_player', { groupId, role: 'primary' })
      for (const steamId of sids) await this.database.create('steam_monitor_player', { groupId, steamId, role: 'primary' })
    }
  }

  async savePushGroups(pushGroups: ReadonlyMap<string, readonly string[]>): Promise<void> {
    const primary = new Set((await this.database.get('steam_monitor_player', { role: 'primary' })).map((row) => `${row.groupId}\u0000${row.steamId}`))
    const routes = [...pushGroups]
      .flatMap(([steamId, groups]) => groups.map((groupId) => ({ groupId, steamId, role: 'route' as const })))
      .filter((row) => !primary.has(`${row.groupId}\u0000${row.steamId}`))
    const keep = new Set(routes.map((row) => `${row.groupId}\u0000${row.steamId}`))
    for (const row of await this.database.get('steam_monitor_player', { role: 'route' })) {
      if (!keep.has(`${row.groupId}\u0000${row.steamId}`)) await this.database.remove('steam_monitor_player', { groupId: row.groupId, steamId: row.steamId })
    }
    if (routes.length) await this.database.upsert('steam_monitor_player', routes, ['groupId', 'steamId'])
  }

  async saveSwitches(monitor: ReadonlyMap<string, boolean>, achievement: ReadonlyMap<string, boolean>): Promise<void> {
    const rows = await this.database.get('steam_monitor_group', {})
    for (const row of rows) {
      await this.database.set('steam_monitor_group', { groupId: row.groupId }, {
        monitorOn: monitor.get(row.groupId) ?? true,
        achievementOn: achievement.get(row.groupId) ?? true,
      })
    }
  }

  async saveNotifyTargets(targets: ReadonlyMap<string, NotifyTarget>): Promise<void> {
    const existing = new Map((await this.database.get('steam_monitor_group', {})).map((row) => [row.groupId, row]))
    for (const [groupId, target] of targets) {
      const previous = existing.get(groupId)
      await this.database.upsert('steam_monitor_group', [{
        groupId, platform: target.platform, selfId: target.selfId, channelId: target.channelId,
        guildId: target.guildId ?? null,
        monitorOn: previous?.monitorOn ?? true,
        achievementOn: previous?.achievementOn ?? true,
      }], 'groupId')
    }
  }

  async saveBindings(bindings: ReadonlyMap<string, PlayerBinding>): Promise<void> {
    await this.database.remove('steam_monitor_binding', {})
    const rows = [...bindings].flatMap(([key, binding]) => {
      const separator = key.indexOf(':')
      if (separator < 0) return []
      return [{ platform: key.slice(0, separator), userId: key.slice(separator + 1), steamId: binding.sid, nickname: binding.nickname }]
    })
    for (const row of rows) await this.database.create('steam_monitor_binding', row)
  }

  async savePresence(onlineSince: ReadonlyMap<string, number>, pending: ReadonlyMap<string, PendingOffline>): Promise<void> {
    await this.database.remove('steam_monitor_presence', {})
    const rows = [...new Set([...onlineSince.keys(), ...pending.keys()])].map((steamId) => ({
      steamId, onlineSince: onlineSince.get(steamId) ?? null, pending: asObject(pending.get(steamId)),
    }))
    for (const row of rows) await this.database.create('steam_monitor_presence', row)
  }

  async savePlayerState(groupId: string, state: GroupPlayerState): Promise<void> {
    await this.database.remove('steam_monitor_player_state', { groupId })
    const rows: { groupId: string; steamId: string; state: Record<string, unknown>; quitTimes: Record<string, unknown>; recentGames: string[]; updatedAt: number }[] = [...state.states].map(([steamId, value]) => ({
      groupId, steamId, state: asObject(value), quitTimes: {}, recentGames: [], updatedAt: state.updatedAt,
    }))
    rows.push({
      groupId, steamId: '', state: {}, recentGames: [...state.recentGames], updatedAt: state.updatedAt,
      quitTimes: Object.fromEntries([...state.quitTimes].map(([sid, times]) => [sid, Object.fromEntries(times)])),
    })
    for (const row of rows) await this.database.create('steam_monitor_player_state', row)
  }

  async saveSessions(dump: SessionDump): Promise<void> {
    await this.database.remove('steam_monitor_session', {})
    const rows = [...dump].flatMap(([groupId, sessions]) => [...sessions].map(([steamId, session]) => ({
      groupId, steamId, gameId: session.gameid, state: session.state, startedAt: session.startedAt,
      exitDeadline: session.exitDeadline, exitedAt: session.exitedAt, closedAt: session.closedAt,
      playerName: session.playerName, gameName: session.gameName, avatarUrl: session.avatarUrl,
    })))
    for (const row of rows) await this.database.create('steam_monitor_session', row)
  }

  async saveSettings(settings: ReadonlyMap<string, unknown>): Promise<void> {
    const rows = [...settings].filter(([key]) => key !== '__rankPushAll').map(([key, value]) => ({ key, value: { value } }))
    await this.transaction(async (database) => {
      for (const row of await database.get('steam_monitor_setting', {})) {
        if (row.key !== '__rankPushAll') await database.remove('steam_monitor_setting', { key: row.key })
      }
      for (const row of rows) await database.create('steam_monitor_setting', row)
    })
  }

  async saveRankPush(groups: readonly string[], all: boolean): Promise<void> {
    await this.database.remove('steam_monitor_rank_push', {})
    const rows = [...new Set(groups)].map((groupId) => ({ groupId, enabled: true }))
    for (const row of rows) await this.database.create('steam_monitor_rank_push', row)
    await this.database.upsert('steam_monitor_setting', [{ key: '__rankPushAll', value: { value: all } }], 'key')
  }

  async saveRanking(playRecords: unknown, sessionRecords: unknown): Promise<void> {
    await this.database.remove('steam_monitor_play_daily', {})
    await this.database.remove('steam_monitor_session_record', {})
    const daily: { day: string; steamId: string; gameId: string; name: string; minutes: number }[] = []
    for (const [day, sids] of Object.entries(record(playRecords))) {
      for (const [steamId, games] of Object.entries(record(sids))) {
        for (const [gameId, value] of Object.entries(record(games))) {
          const game = record(value)
          daily.push({ day, steamId, gameId, name: text(game.name), minutes: Number(game.minutes) || 0 })
        }
      }
    }
    for (const row of daily) await this.database.create('steam_monitor_play_daily', row)
    const sessions: SteamMonitorSessionRecord[] = []
    for (const [steamId, entries] of Object.entries(record(sessionRecords))) {
      if (!Array.isArray(entries)) continue
      for (const raw of entries) {
        const entry = record(raw)
        sessions.push({
          sessionId: text(entry.sessionId), steamId, gameId: text(entry.gameid), gameName: text(entry.gameName),
          startedAt: Number(entry.startTime) || 0, endedAt: Number(entry.endTime) || 0,
          duration: Number(entry.durationMin) || 0, day: text(entry.date), groupId: text(entry.groupId),
        })
      }
    }
    for (const row of sessions) await this.database.create('steam_monitor_session_record', row)
  }
}
