/**
 * 游戏库快照的内存存储与加载校验。
 *
 * 对应原插件 src/infrastructure/persistence/owned_games_store.py。
 * 与原实现的差别：JSON 文件 / os.replace 由宿主数据库端口取代；这里在 flush 时深拷贝，
 * load 时按原规则校验，供测试及不接数据库的场景使用。
 */
import { isRecord } from '../../domain/pyObject.js'
import { pyInt, pyStr, pyTruthy } from '../../domain/pyCompat.js'
import type {
  OwnedDelivery,
  OwnedPendingItem,
  OwnedPlayerState,
  OwnedRecentEntry,
  OwnedGamesStore,
  StoredOwnedGames,
} from '../../application/ports/ownedGamesStore.js'

export const newOwnedPlayerState = (): OwnedPlayerState => ({
  ids: [],
  baselineAt: 0,
  lastOkAt: 0,
  failCount: 0,
  grace: new Map(),
  pending: [],
  recent: [],
})

const field = (record: Record<string, unknown>, camel: string, snake = camel): unknown =>
  Object.hasOwn(record, camel) ? record[camel] : record[snake]

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

function normalizeDeliveries(value: unknown): OwnedDelivery[] {
  const deliveries: OwnedDelivery[] = []
  for (const raw of list(value)) {
    if (!isRecord(raw)) continue
    const noti = field(raw, 'noti', 'noti')
    if (!isRecord(noti)) continue
    deliveries.push({ groupId: pyStr(field(raw, 'groupId', 'group_id') || ''), noti: structuredClone(noti) })
  }
  return deliveries
}

function normalizePendingItem(raw: unknown): OwnedPendingItem | null {
  if (!isRecord(raw)) return null
  const kind = pyStr(field(raw, 'kind') || 'owned').trim()
  const deliveries = normalizeDeliveries(field(raw, 'deliveries'))
  const base = {
    addedAt: pyInt(field(raw, 'addedAt', 'added_at') || 0) ?? 0,
    tries: pyInt(field(raw, 'tries') || 0) ?? 0,
    render: pyTruthy(field(raw, 'render') ?? true),
    groups: list(field(raw, 'groups')).map(pyStr),
    deliveries,
  }
  if (kind === 'owned_batch') {
    const rawItems = list(field(raw, 'items')).slice(0, 50)
    const items: { appid: string; name: string }[] = []
    for (const rawItem of rawItems) {
      if (!isRecord(rawItem) || rawItem.appid === null || rawItem.appid === undefined) continue
      const appid = rawItem.appid
      items.push({ appid: pyStr(appid), name: pyStr(rawItem.name || `AppID ${appid}`) })
    }
    if (!items.length) return null
    const page = Math.max(1, pyInt(field(raw, 'page') || 1) ?? 1)
    const pages = Math.max(1, pyInt(field(raw, 'pages') || 1) ?? 1)
    const addedCount = Math.max(0, pyInt(field(raw, 'addedCount', 'added_count') || 0) ?? 0)
    const shownCount = Math.max(0, pyInt(field(raw, 'shownCount', 'shown_count') || 0) ?? 0)
    const pageSize = Math.max(0, pyInt(field(raw, 'pageSize', 'page_size') || 0) ?? 0)
    return { ...base, kind: 'owned_batch', items, page, pages, addedCount, shownCount, pageSize }
  }
  const appid = field(raw, 'appid')
  if (appid === null || appid === undefined) return null
  const cardData = field(raw, 'cardData', 'card_data')
  const entry: OwnedPendingItem = {
    ...base,
    appid: pyStr(appid),
    name: pyStr(field(raw, 'name') || `AppID ${appid}`),
  }
  if (isRecord(cardData)) entry.cardData = structuredClone(cardData)
  return entry
}

/** 校验并规范单玩家状态；非法返回 null（对应 Python _normalize_state）。 */
export function normalizeOwnedPlayerState(raw: unknown): OwnedPlayerState | null {
  if (!isRecord(raw)) return null
  const rawIds = field(raw, 'ids')
  if (!Array.isArray(rawIds)) return null
  const ids: number[] = []
  for (const value of rawIds) {
    const parsed = pyInt(value)
    if (parsed === null) return null
    ids.push(parsed)
  }
  ids.sort((a, b) => a - b)
  const grace = new Map<string, number>()
  const rawGrace = field(raw, 'grace')
  const graceEntries = rawGrace instanceof Map ? rawGrace.entries() : isRecord(rawGrace) ? Object.entries(rawGrace) : []
  if (isRecord(rawGrace) || rawGrace instanceof Map) {
    for (const [appid, stamp] of graceEntries) {
      const parsed = pyInt(stamp)
      if (parsed !== null) grace.set(appid, parsed)
    }
  }
  const pending: OwnedPendingItem[] = []
  for (const item of list(field(raw, 'pending'))) {
    const entry = normalizePendingItem(item)
    if (entry) pending.push(entry)
  }
  const recent: OwnedRecentEntry[] = []
  for (const item of list(field(raw, 'recent'))) {
    if (!isRecord(item) || item.appid === null || item.appid === undefined) continue
    const addedAt = pyInt(field(item, 'addedAt', 'added_at') || 0)
    if (addedAt === null) continue
    recent.push({
      appid: pyStr(item.appid),
      name: pyStr(item.name || `AppID ${item.appid}`),
      addedAt,
    })
  }
  return {
    ids: [...new Set(ids)],
    baselineAt: pyInt(field(raw, 'baselineAt', 'baseline_at') || 0) ?? 0,
    lastOkAt: pyInt(field(raw, 'lastOkAt', 'last_ok_at') || 0) ?? 0,
    failCount: pyInt(field(raw, 'failCount', 'fail_count') || 0) ?? 0,
    grace,
    pending,
    recent: recent.slice(-20),
  }
}

/** 接受已解析的数据库快照或 Python JSON 形状，拒绝非法根节点 / players。 */
export function normalizeOwnedSnapshot(raw: unknown): Map<string, OwnedPlayerState> {
  if (!isRecord(raw)) return new Map()
  const rawPlayers = raw.players instanceof Map ? Object.fromEntries(raw.players) : raw.players
  const players = rawPlayers
  if (!isRecord(players)) return new Map()
  const cleaned = new Map<string, OwnedPlayerState>()
  for (const [sid, state] of Object.entries(players)) {
    const normalized = normalizeOwnedPlayerState(state)
    if (normalized) cleaned.set(pyStr(sid), normalized)
  }
  return cleaned
}

export class InMemoryOwnedGamesStore implements OwnedGamesStore {
  readonly players = new Map<string, OwnedPlayerState>()
  private saved: StoredOwnedGames = { version: 1, players: new Map() }

  constructor(initial?: unknown) {
    if (initial !== undefined) this.loadSnapshot(initial)
    else this.saved = { version: 1, players: new Map() }
  }

  private loadSnapshot(raw: unknown): void {
    const normalized = normalizeOwnedSnapshot(raw)
    this.players.clear()
    for (const [sid, state] of normalized) this.players.set(sid, state)
    this.saved = structuredClone({ version: 1, players: this.players })
  }

  async load(): Promise<void> {
    this.loadSnapshot(this.saved)
  }

  /** 导出已落盘快照，模拟宿主重新读取数据库；调用方不会拿到内部可变对象。 */
  snapshot(): StoredOwnedGames {
    return structuredClone(this.saved)
  }

  async flush(): Promise<void> {
    this.saved = structuredClone({ version: 1, players: this.players })
  }

  forget(steamId: string): boolean {
    return this.players.delete(pyStr(steamId))
  }

  clear(): void {
    this.players.clear()
  }

  prune(activeSteamIds: Iterable<string>): string[] {
    const active = new Set([...activeSteamIds].map(pyStr))
    const stale = [...this.players.keys()].filter((sid) => !active.has(sid))
    for (const sid of stale) this.players.delete(sid)
    return stale
  }
}
