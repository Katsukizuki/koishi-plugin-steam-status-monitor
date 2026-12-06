/**
 * 持久化端口。
 *
 * 原插件把运行状态拆成若干 JSON 文档按需整体重写（steam_groups.json、group_switches.json、
 * 每个群的 states / last_quit_times / recent_games、playing_sessions.json、presence_*.json …）。
 * 这里保持同样的粒度：内存里的 Map 是唯一事实来源，每个 save* 把对应的表整体同步到数据库。
 * 哪些改动立即落盘、哪些走 300 秒节流，由应用层的 PersistenceCoordinator 决定，端口本身不缓存。
 *
 * 宿主层用 minato 实现；InMemoryMonitorStore 供测试与不接数据库的场景使用。
 */
import type { NotifyTarget } from '../../domain/notifyTarget.js'
import type { PlayerSnapshot } from '../../domain/types.js'
import type { SessionState } from '../../domain/monitoring/session.js'

/** QQ / 备注与 SteamID 的绑定。键是 QQ 号或 `__remark:<steamid>`。 */
export interface PlayerBinding {
  sid: string
  /** 自定义备注；只有 QQ 号没有备注时为 "*"。 */
  nickname: string
}

/** 下线防抖的待定项（按 SteamID 全局合并，跨重启保持）。 */
export interface PendingOffline {
  detectedAt: number
  deadline: number
  lastSeenOfflineAt: number
  onlineSince: number | null
  onlineMinutes: number | null
  name: string
  avatarUrl: string | null
}

/** 持久化的会话条目，对应原实现 SessionService.dump() 的每一项。 */
export interface SessionDumpEntry {
  sid: string
  gameid: string
  startedAt: number
  state: SessionState
  groupId: string
  exitDeadline: number | null
  exitedAt: number | null
  closedAt: number | null
  playerName: string
  gameName: string
  avatarUrl: string | null
}

/** groupId → sid → 会话条目。 */
export type SessionDump = Map<string, Map<string, SessionDumpEntry>>

/** 每个群按玩家保存的状态，对应原实现的 group_<id>_states / last_quit_times / recent_games 三个文件。 */
export interface GroupPlayerState {
  states: ReadonlyMap<string, PlayerSnapshot>
  quitTimes: ReadonlyMap<string, ReadonlyMap<string, number>>
  recentGames: readonly string[]
  /** 最近一次落盘的时刻（Unix 秒），取代原实现依赖的文件修改时间。 */
  updatedAt: number
}

/** 启动时一次性读出的全部持久化数据。缺失或损坏的部分以空值出现。 */
export interface StoredSnapshot {
  /** groupId → 主监控的 SteamID 列表。 */
  groups: ReadonlyMap<string, readonly string[]>
  /** SteamID → 分发路由（联动推送）的群列表。 */
  pushGroups: ReadonlyMap<string, readonly string[]>
  monitorEnabled: ReadonlyMap<string, boolean>
  achievementEnabled: ReadonlyMap<string, boolean>
  /** groupId → 投递目标。 */
  notifyTargets: ReadonlyMap<string, NotifyTarget>
  bindings: ReadonlyMap<string, PlayerBinding>
  presence: {
    onlineSince: ReadonlyMap<string, number>
    pending: ReadonlyMap<string, PendingOffline>
  }
  playerStates: ReadonlyMap<string, GroupPlayerState>
  sessions: SessionDump
  /** `/steam set` 写回的配置覆盖层。 */
  settings: ReadonlyMap<string, unknown>
  rankPush: { groups: readonly string[]; all: boolean }
  /** 排行账本的原始 JSON：day → SteamID → gameid → 分钟，以及 SteamID → 单局记录列表。 */
  ranking: { playRecords: unknown; sessionRecords: unknown }
}

export interface MonitorStore {
  load(): Promise<StoredSnapshot>

  saveGroups(groups: ReadonlyMap<string, readonly string[]>): Promise<void>
  savePushGroups(pushGroups: ReadonlyMap<string, readonly string[]>): Promise<void>
  saveSwitches(
    monitor: ReadonlyMap<string, boolean>,
    achievement: ReadonlyMap<string, boolean>,
  ): Promise<void>
  saveNotifyTargets(targets: ReadonlyMap<string, NotifyTarget>): Promise<void>
  saveBindings(bindings: ReadonlyMap<string, PlayerBinding>): Promise<void>
  /** 在线状态变化时立即写，不走节流。 */
  savePresence(
    onlineSince: ReadonlyMap<string, number>,
    pending: ReadonlyMap<string, PendingOffline>,
  ): Promise<void>
  savePlayerState(groupId: string, state: GroupPlayerState): Promise<void>
  saveSessions(dump: SessionDump): Promise<void>
  saveSettings(settings: ReadonlyMap<string, unknown>): Promise<void>
  saveRankPush(groups: readonly string[], all: boolean): Promise<void>
  /** 排行账本（游玩分钟日聚合与单局记录），随节流落盘一起写。 */
  saveRanking(playRecords: unknown, sessionRecords: unknown): Promise<void>
}

export const emptySnapshot = (): StoredSnapshot => ({
  groups: new Map(),
  pushGroups: new Map(),
  monitorEnabled: new Map(),
  achievementEnabled: new Map(),
  notifyTargets: new Map(),
  bindings: new Map(),
  presence: { onlineSince: new Map(), pending: new Map() },
  playerStates: new Map(),
  sessions: new Map(),
  settings: new Map(),
  rankPush: { groups: [], all: false },
  ranking: { playRecords: null, sessionRecords: null },
})

type SaveName =
  | 'groups'
  | 'pushGroups'
  | 'switches'
  | 'notifyTargets'
  | 'bindings'
  | 'presence'
  | 'playerState'
  | 'sessions'
  | 'settings'
  | 'rankPush'
  | 'ranking'

/** 全内存实现：保存什么就留什么，load() 原样返回；记录每次保存的名称，便于断言落盘时机。 */
export class InMemoryMonitorStore implements MonitorStore {
  private data: StoredSnapshot = emptySnapshot()
  private readonly playerStates = new Map<string, GroupPlayerState>()
  /** 按先后顺序记录的保存动作。 */
  readonly saves: SaveName[] = []

  constructor(initial?: Partial<StoredSnapshot>) {
    if (initial) this.data = { ...emptySnapshot(), ...initial }
  }

  async load(): Promise<StoredSnapshot> {
    return { ...this.data, playerStates: new Map(this.playerStates) }
  }

  async saveGroups(groups: ReadonlyMap<string, readonly string[]>): Promise<void> {
    this.saves.push('groups')
    this.data = { ...this.data, groups: new Map(groups) }
  }

  async savePushGroups(pushGroups: ReadonlyMap<string, readonly string[]>): Promise<void> {
    this.saves.push('pushGroups')
    this.data = { ...this.data, pushGroups: new Map(pushGroups) }
  }

  async saveSwitches(monitor: ReadonlyMap<string, boolean>, achievement: ReadonlyMap<string, boolean>): Promise<void> {
    this.saves.push('switches')
    this.data = { ...this.data, monitorEnabled: new Map(monitor), achievementEnabled: new Map(achievement) }
  }

  async saveNotifyTargets(targets: ReadonlyMap<string, NotifyTarget>): Promise<void> {
    this.saves.push('notifyTargets')
    this.data = { ...this.data, notifyTargets: new Map(targets) }
  }

  async saveBindings(bindings: ReadonlyMap<string, PlayerBinding>): Promise<void> {
    this.saves.push('bindings')
    this.data = { ...this.data, bindings: new Map(bindings) }
  }

  async savePresence(onlineSince: ReadonlyMap<string, number>, pending: ReadonlyMap<string, PendingOffline>): Promise<void> {
    this.saves.push('presence')
    this.data = { ...this.data, presence: { onlineSince: new Map(onlineSince), pending: new Map(pending) } }
  }

  async savePlayerState(groupId: string, state: GroupPlayerState): Promise<void> {
    this.saves.push('playerState')
    this.playerStates.set(groupId, state)
  }

  async saveSessions(dump: SessionDump): Promise<void> {
    this.saves.push('sessions')
    this.data = { ...this.data, sessions: new Map([...dump].map(([gid, sids]) => [gid, new Map(sids)])) }
  }

  async saveSettings(settings: ReadonlyMap<string, unknown>): Promise<void> {
    this.saves.push('settings')
    this.data = { ...this.data, settings: new Map(settings) }
  }

  async saveRankPush(groups: readonly string[], all: boolean): Promise<void> {
    this.saves.push('rankPush')
    this.data = { ...this.data, rankPush: { groups: [...groups], all } }
  }

  async saveRanking(playRecords: unknown, sessionRecords: unknown): Promise<void> {
    this.saves.push('ranking')
    this.data = { ...this.data, ranking: { playRecords, sessionRecords } }
  }
}
