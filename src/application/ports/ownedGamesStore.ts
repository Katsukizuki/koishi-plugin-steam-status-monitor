/**
 * 游戏库快照的持久化端口与数据形状。
 *
 * 对应原插件 src/infrastructure/persistence/owned_games_store.py；与 MonitorStore 一样，
 * 内存 Map 是唯一事实来源，端口只负责整份快照的异步 load / save。宿主数据库稍后实现。
 */
export const OWNED_GAMES_SCHEMA_VERSION = 1

export interface OwnedRecentEntry {
  appid: string
  name: string
  addedAt: number
}

export interface OwnedDelivery {
  groupId: string
  noti: Record<string, unknown>
}

export interface OwnedPendingItem {
  kind?: 'owned_batch'
  appid?: string
  name?: string
  addedAt: number
  tries: number
  render: boolean
  groups: string[]
  deliveries: OwnedDelivery[]
  cardData?: Record<string, unknown>
  page?: number
  pages?: number
  addedCount?: number
  shownCount?: number
  pageSize?: number
  items?: { appid: string; name: string }[]
}

export interface OwnedPlayerState {
  ids: number[]
  baselineAt: number
  lastOkAt: number
  failCount: number
  grace: Map<string, number>
  pending: OwnedPendingItem[]
  recent: OwnedRecentEntry[]
}

export interface StoredOwnedGames {
  version: number
  players: Map<string, OwnedPlayerState>
}

/** 服务与数据库实现之间的边界；调用方（服务）负责每玩家串行化。 */
export interface OwnedGamesStore {
  readonly players: Map<string, OwnedPlayerState>
  load(): Promise<void>
  flush(): Promise<void>
  forget(steamId: string): boolean
  clear(): void
  prune(activeSteamIds: Iterable<string>): string[]
}
