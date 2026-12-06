/** Minato 游戏库快照仓库；复用应用层校验规则，避免数据库中的坏数据进入同步循环。 */
import type { Database } from '@cordisjs/plugin-database'
import type { OwnedGamesStore, OwnedPlayerState } from '../../application/ports/ownedGamesStore.js'
import { InMemoryOwnedGamesStore, normalizeOwnedPlayerState } from '../../infrastructure/ownedGames/ownedGamesStore.js'

export class MinatoOwnedGamesStore extends InMemoryOwnedGamesStore implements OwnedGamesStore {
  constructor(private readonly database: Database) {
    super()
  }

  override async load(): Promise<void> {
    const rows = await this.database.get('steam_monitor_owned_games', {})
    this.players.clear()
    for (const row of rows) {
      const state = normalizeOwnedPlayerState({
        ids: row.ids, baselineAt: row.baselineAt, lastOkAt: row.lastOkAt, failCount: row.failCount,
        grace: row.grace, pending: row.pending, recent: row.recent,
      })
      if (state) this.players.set(row.steamId, state)
    }
  }

  override async flush(): Promise<void> {
    const rows = [...this.players].map(([steamId, state]) => this.toRow(steamId, state))
    await this.database.remove('steam_monitor_owned_games', {})
    for (const row of rows) await this.database.create('steam_monitor_owned_games', row)
  }

  private toRow(steamId: string, state: OwnedPlayerState) {
    return {
      steamId,
      ids: [...state.ids],
      baselineAt: state.baselineAt,
      lastOkAt: state.lastOkAt,
      failCount: state.failCount,
      grace: Object.fromEntries(state.grace),
      pending: structuredClone(state.pending) as unknown as Record<string, unknown>[],
      recent: structuredClone(state.recent) as unknown as Record<string, unknown>[],
    }
  }
}
