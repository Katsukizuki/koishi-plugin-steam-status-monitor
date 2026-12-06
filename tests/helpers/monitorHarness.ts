/**
 * 监控相关的应用层测试共用的夹具：把状态、通知管线、会话服务、在线状态跟踪、状态变更检测按真实接线组装起来。
 *
 * 默认配置对齐原插件测试里的 FakePlugin（test_status_change_quit.py）：开局 / 结束播报开，
 * 成就轮询与波动提示关，上下线推送默认关（opt-in）。g1、g2 各有一个可投递的目标。
 */
import type { Clock } from '../../src/application/ports/clock.js'
import { createFakeClock } from './harness.js'
import { createCapturingLogger } from './harness.js'
import { NotificationPipeline } from '../../src/application/notifications/notificationPipeline.js'
import { SessionService, type AchievementHooks, type PlayRecorder } from '../../src/application/monitoring/sessionService.js'
import { PresenceTracker } from '../../src/application/monitoring/presenceTracker.js'
import { STATUS_UNSET, StatusChangeTracker } from '../../src/application/monitoring/statusChangeTracker.js'
import type { MonitorSettings } from '../../src/application/state/monitorSettings.js'
import type { NotificationItem } from '../../src/application/state/notificationItem.js'
import { MonitorState } from '../../src/application/state/monitorState.js'
import type { MessageElement, Messenger } from '../../src/application/ports/messenger.js'
import { describeElements } from '../../src/application/ports/messenger.js'
import type { NotifyTarget } from '../../src/domain/notifyTarget.js'
import type { AchievementFilter } from '../../src/application/ports/achievements.js'
import { InMemoryMonitorStore } from '../../src/application/ports/store.js'
import { PersistenceCoordinator } from '../../src/application/persistence/persistenceCoordinator.js'
import { RankingService } from '../../src/application/ranking/rankingService.js'
import { MonitorControlService } from '../../src/application/monitoring/monitorControlService.js'
import { MonitorAdminService } from '../../src/application/monitoring/monitorAdminService.js'
import type { PlayerSnapshot } from '../../src/domain/types.js'
import { endGameTip } from '../../src/domain/sessionQuit.js'

export interface SentMessage {
  target: NotifyTarget
  elements: readonly MessageElement[]
}

export interface MonitorHarnessOptions {
  settings?: Partial<MonitorSettings>
  now?: number
  /** 替换发送实现（默认记录到 sent）。 */
  send?: Messenger['send']
  /** 替换图片渲染（默认返回 null：不开图片时不会被调用）。 */
  renderImage?: (item: NotificationItem) => Promise<Buffer | null>
  achievements?: AchievementHooks | null
}

export interface MonitorHarness {
  state: MonitorState
  settings: MonitorSettings
  clock: Clock
  now(): number
  setNow(seconds: number): void
  pipeline: NotificationPipeline
  sessions: SessionService
  presence: PresenceTracker
  tracker: StatusChangeTracker
  sent: SentMessage[]
  rendered: NotificationItem[]
  /** (sid, gameid, gameName, durationMin) */
  playtime: [string, string, string, number][]
  /** 当前队列里的通知，按群；每个条目已展开成“每目标一份”。 */
  queued(groupId: string): NotificationItem[]
  /** 队列里各通知的类型，按入队先后。 */
  queuedTypes(groupId: string): string[]
  /** 对应原测试里的 `plugin._pending_end_notifications` 的键集合。 */
  queuedGroups(): string[]
  /** check_status_change 的等价调用；now 由夹具的时钟提供。 */
  check(
    groupId: string,
    status: PlayerSnapshot | null | typeof STATUS_UNSET,
    options?: { skipPush?: boolean },
  ): Promise<string | null>
}

export const TARGET_1: NotifyTarget = { platform: 'test', selfId: 'bot', channelId: '123', guildId: null }
export const TARGET_2: NotifyTarget = { platform: 'test', selfId: 'bot', channelId: '456', guildId: null }

export const DEFAULT_MONITOR_SETTINGS: MonitorSettings = {
  enableGameStartNotify: true,
  enableGameEndNotify: true,
  enableAchievementPoll: false,
  enableNetworkFluctuationNotify: false,
  enableUserOnlineNotify: false,
  enableUserOfflineNotify: false,
  notifySendText: true,
  notifySendImage: false,
  notifyQuietHours: '0,0',
  gameFilterMode: '全部游戏',
  gameFilterIds: '',
  fixedPollInterval: 0,
  smartPollIntervals: '1,3,5,10,20,30',
}

export function createMonitorHarness(options: MonitorHarnessOptions = {}): MonitorHarness {
  const state = new MonitorState()
  state.groupSteamIds.set('g1', ['s1'])
  state.runningGroups.add('g1')
  state.notifyTargets.set('g1', TARGET_1)
  state.notifyTargets.set('g2', TARGET_2)

  const settings: MonitorSettings = { ...DEFAULT_MONITOR_SETTINGS, ...options.settings }
  const { clock } = createFakeClock()
  let now = options.now ?? 0
  clock.nowSeconds = () => now
  clock.nowMs = () => now * 1000
  clock.nowDate = () => new Date(now * 1000)

  const { logger } = createCapturingLogger()
  const sent: SentMessage[] = []
  const rendered: NotificationItem[] = []
  const pipeline = new NotificationPipeline({
    state,
    settings: () => settings,
    clock,
    logger,
    messenger: {
      send: options.send ?? (async (target, elements) => void sent.push({ target, elements })),
    },
    renderImage:
      options.renderImage ??
      (async (item) => {
        rendered.push(item)
        return null
      }),
  })

  const playtime: [string, string, string, number][] = []
  const recorder: PlayRecorder = {
    recordClosed: (sid, gameid, gameName, _startedAt, _endedAt, durationMin) => {
      playtime.push([sid, gameid, gameName, durationMin])
    },
  }

  const sessions = new SessionService({
    state,
    settings: () => settings,
    logger,
    recorder,
    enqueue: (groupId, items) => void pipeline.enqueue(groupId, items),
    getNotifyTargets: (groupId, sid) => pipeline.getNotifyTargets(groupId, sid),
    sendText: async (target, message) => {
      throw new Error(`unexpected direct send to ${target.channelId}: ${message}`)
    },
    endGameTip: () => 'tip',
    achievements: options.achievements ?? null,
  })
  const presence = new PresenceTracker({
    state,
    settings: () => settings,
    savePresence: () => {},
    enqueue: (groupId, items) => void pipeline.enqueue(groupId, items),
  })
  const tracker = new StatusChangeTracker({
    state,
    settings: () => settings,
    clock,
    steam: { getChineseGameName: async (_gameid, fallbackName) => fallbackName || '未知游戏' },
    sessionService: sessions,
    presence,
    requestSave: () => {},
  })

  return {
    state,
    settings,
    clock,
    now: () => now,
    setNow: (seconds) => {
      now = seconds
    },
    pipeline,
    sessions,
    presence,
    tracker,
    sent,
    rendered,
    playtime,
    queued: (groupId) => state.pendingNotifications.get(groupId) ?? [],
    queuedTypes: (groupId) => (state.pendingNotifications.get(groupId) ?? []).map((item) => item.type),
    queuedGroups: () => [...state.pendingNotifications.keys()],
    check: (groupId, status, checkOptions = {}) =>
      tracker.checkStatusChange(groupId, {
        singleSid: 's1',
        statusOverride: status,
        skipPush: checkOptions.skipPush,
      }),
  }
}

/** 把一次发送压成一行文本，便于断言。 */
export const sentText = (harness: MonitorHarness, index = 0): string => describeElements(harness.sent[index]!.elements)

export { STATUS_UNSET, endGameTip }

// ---- 管理员 / 启停 / 持久化测试用的夹具 ----

/** 记录调用的成就运行时替身。 */
export interface RecordingAchievements {
  cancelled: (AchievementFilter | undefined)[]
  forgotten: (AchievementFilter | undefined)[]
  cancelTasks(filter?: AchievementFilter): number
  forget(filter?: AchievementFilter): void
}

export interface AdminHarness extends MonitorHarness {
  store: InMemoryMonitorStore
  persistence: PersistenceCoordinator
  achievements: RecordingAchievements
  owned: { calls: string[] }
  control: MonitorControlService
  admin: MonitorAdminService
  /** 某类保存发生的次数（对应原测试里的 *_saves 计数）。 */
  saveCount(name: string): number
}

export interface AdminHarnessOptions {
  groups?: Record<string, string[]>
  pushGroups?: Record<string, string[]>
  running?: string[]
  maxGroupSize?: number
}

export function createAdminHarness(options: AdminHarnessOptions = {}): AdminHarness {
  const harness = createMonitorHarness()
  const state = harness.state
  state.groupSteamIds.clear()
  state.runningGroups.clear()
  state.notifyTargets.clear()
  for (const [groupId, sids] of Object.entries(options.groups ?? {})) state.groupSteamIds.set(groupId, [...sids])
  for (const [sid, targets] of Object.entries(options.pushGroups ?? {})) state.pushGroups.set(sid, [...targets])
  for (const groupId of options.running ?? []) state.runningGroups.add(groupId)

  const { logger } = createCapturingLogger()
  const store = new InMemoryMonitorStore()
  const ranking = new RankingService({ clock: harness.clock, logger })
  const persistence = new PersistenceCoordinator({ state, store, clock: harness.clock, logger, ranking, sessions: harness.sessions })

  const achievements: RecordingAchievements = {
    cancelled: [],
    forgotten: [],
    cancelTasks(filter) {
      achievements.cancelled.push(filter)
      return 1
    },
    forget(filter) {
      achievements.forgotten.push(filter)
    },
  }
  const owned = {
    calls: [] as string[],
    forgetAndFlush: async (steamId: string) => void owned.calls.push(`forget:${steamId}`),
    pruneOrphans: async () => void owned.calls.push('prune'),
    clearAndFlush: async () => void owned.calls.push('clear'),
  }
  const control = new MonitorControlService({
    state,
    persistence,
    sessions: harness.sessions,
    achievements,
    hasApiKey: () => true,
    clock: harness.clock,
    steam: { fetchPlayerStatusesBatch: async () => new Map() },
  })
  const admin = new MonitorAdminService({
    state,
    persistence,
    control,
    sessions: harness.sessions,
    achievements,
    ownedGames: owned,
    maxGroupSize: options.maxGroupSize ?? 5,
    logger,
  })

  return {
    ...harness,
    store,
    persistence,
    achievements,
    owned,
    control,
    admin,
    saveCount: (name) => store.saves.filter((saved) => saved === name).length,
  }
}

/** 一个可投递的目标，渠道号即群号（对应原测试里的 `platform:GroupMessage:0_<群号>`）。 */
export const groupTarget = (groupId: string): NotifyTarget => ({
  platform: '3640631607',
  selfId: 'bot',
  channelId: groupId,
  guildId: null,
})
