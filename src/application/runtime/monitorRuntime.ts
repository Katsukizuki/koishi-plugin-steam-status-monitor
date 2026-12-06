/**
 * 应用层运行时组装：所有有状态服务都在这里 new 出来，不在模块顶层共享。
 * host/ 只负责提供 Cordis 会话、数据库与资源；本文件可完全在 Vitest 中启动和卸载。
 */
import { resolveConfig, type Config } from '../../config.js'
import type { PlayerSnapshot } from '../../domain/types.js'
import type { Logger } from '../../infrastructure/logging/logger.js'
import type { Clock, Scheduler } from '../ports/clock.js'
import type { Messenger } from '../ports/messenger.js'
import type { MonitorStore } from '../ports/store.js'
import type { AchievementHooks } from '../monitoring/sessionService.js'
import { noAchievements, type AchievementRuntime } from '../ports/achievements.js'
import { MonitorState } from '../state/monitorState.js'
import { monitorSettingsOf, type MonitorSettings } from '../state/monitorSettings.js'
import { RankingService } from '../ranking/rankingService.js'
import { NotificationPipeline } from '../notifications/notificationPipeline.js'
import { PersistenceCoordinator } from '../persistence/persistenceCoordinator.js'
import { SessionService } from '../monitoring/sessionService.js'
import { PresenceTracker } from '../monitoring/presenceTracker.js'
import { StatusChangeTracker } from '../monitoring/statusChangeTracker.js'
import { MonitorControlService } from '../monitoring/monitorControlService.js'
import { MonitorAdminService, type OwnedGamesCleanup } from '../monitoring/monitorAdminService.js'
import { MonitorEngine, resumeRunningGroups } from '../monitoring/monitorEngine.js'
import { endGameTip } from '../../domain/sessionQuit.js'

export interface MonitorRuntimeDeps {
  config: Config
  clock: Clock
  scheduler: Scheduler
  logger: Logger
  store: MonitorStore
  messenger: Pick<Messenger, 'send'>
  steam: {
    fetchPlayerStatusesBatch(steamIds: readonly string[], retry?: number, signal?: AbortSignal): Promise<Map<string, PlayerSnapshot>>
    getChineseGameName(gameid: unknown, fallbackName?: string | null): Promise<string>
  }
  renderImage: (item: import('../state/notificationItem.js').NotificationItem) => Promise<Buffer | null>
  achievements?: (AchievementRuntime & AchievementHooks & { cancelAll?(): Promise<void> }) | ((state: MonitorState) => AchievementRuntime & AchievementHooks & { cancelAll?(): Promise<void> }) | null
  ownedGames?: OwnedGamesCleanup | null
  /** 配置覆盖层合并后的监控设置；指令层可注入热更新 Provider。 */
  settings?: () => MonitorSettings
  hasApiKey?: () => boolean
  /** 持久化水合后、主循环启动前调用（成就黑名单校验、游戏库加载等）。 */
  initialize?: () => Promise<void> | void
  /** 主循环每分钟钩子（排行日推等）。 */
  onMinute?: (now: Date, signal: AbortSignal) => Promise<void> | void
  /** 卸载时停止独立游戏库循环。 */
  stopOwnedGames?: () => Promise<void> | void
}

const disabledAchievements: AchievementRuntime & AchievementHooks = {
  ...noAchievements,
  ensurePoll: async () => {},
  onSessionClosed: () => null,
  delayedFinalCheck: () => {},
}

export class MonitorRuntime {
  readonly state: MonitorState
  readonly ranking: RankingService
  readonly pipeline: NotificationPipeline
  readonly persistence: PersistenceCoordinator
  readonly sessions: SessionService
  readonly presence: PresenceTracker
  readonly tracker: StatusChangeTracker
  readonly control: MonitorControlService
  readonly admin: MonitorAdminService
  readonly engine: MonitorEngine

  private readonly deps: MonitorRuntimeDeps
  private readonly achievements: AchievementRuntime & AchievementHooks & { cancelAll?(): Promise<void> }
  private readonly settings: () => MonitorSettings
  private started = false
  private stopping: Promise<void> | null = null

  constructor(deps: MonitorRuntimeDeps) {
    this.deps = deps
    this.state = new MonitorState()
    const achievements = typeof deps.achievements === 'function' ? deps.achievements(this.state) : deps.achievements ?? disabledAchievements
    this.achievements = achievements
    this.ranking = new RankingService({ clock: deps.clock, logger: deps.logger })
    this.settings = deps.settings ?? (() => {
      const merged = resolveConfig({ ...deps.config, ...Object.fromEntries(this.state.settingsOverlay) })
      return monitorSettingsOf(merged)
    })
    this.pipeline = new NotificationPipeline({
      state: this.state,
      settings: this.settings,
      clock: deps.clock,
      logger: deps.logger,
      messenger: deps.messenger,
      renderImage: deps.renderImage,
    })
    this.sessions = new SessionService({
      state: this.state,
      settings: this.settings,
      logger: deps.logger,
      recorder: this.ranking,
      enqueue: (groupId, items) => { this.pipeline.enqueue(groupId, items) },
      getNotifyTargets: (groupId, sid) => this.pipeline.getNotifyTargets(groupId, sid),
      sendText: (target, message) => deps.messenger.send(target, [{ type: 'text', text: message }]),
      endGameTip,
      achievements,
    })
    this.presence = new PresenceTracker({
      state: this.state,
      settings: this.settings,
      savePresence: () => { void this.persistence.savePresence() },
      enqueue: (groupId, items) => { this.pipeline.enqueue(groupId, items) },
    })
    this.persistence = new PersistenceCoordinator({
      state: this.state,
      store: deps.store,
      clock: deps.clock,
      logger: deps.logger,
      ranking: this.ranking,
      sessions: this.sessions,
    })
    this.tracker = new StatusChangeTracker({
      state: this.state,
      settings: this.settings,
      clock: deps.clock,
      steam: deps.steam,
      sessionService: this.sessions,
      presence: this.presence,
      requestSave: () => { void this.persistence.savePersistentData() },
    })
    this.control = new MonitorControlService({
      state: this.state,
      persistence: this.persistence,
      sessions: this.sessions,
      achievements,
      hasApiKey: deps.hasApiKey ?? (() => Boolean(deps.config.steamApiKey)),
      clock: deps.clock,
      steam: deps.steam,
    })
    this.admin = new MonitorAdminService({
      state: this.state,
      persistence: this.persistence,
      control: this.control,
      sessions: this.sessions,
      achievements,
      ownedGames: deps.ownedGames ?? null,
      maxGroupSize: deps.config.maxGroupSize,
      logger: deps.logger,
    })
    this.engine = new MonitorEngine({
      state: this.state,
      clock: deps.clock,
      scheduler: deps.scheduler,
      logger: deps.logger,
      settings: this.settings,
      detailedPollLog: () => deps.config.detailedPollLog,
      steam: deps.steam,
      tracker: this.tracker,
      sessions: this.sessions,
      pipeline: this.pipeline,
      presence: this.presence,
      persistence: this.persistence,
      hooks: { onMinute: deps.onMinute },
    })
  }

  /** 水合持久化数据、恢复运行群，再启动 10 秒初始化轮询与整分钟主循环。 */
  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    const loaded = await this.persistence.load()
    if (!loaded) {
      this.started = false
      throw new Error('持久化数据加载失败，已取消启动以避免覆盖现有数据')
    }
    await this.deps.initialize?.()
    resumeRunningGroups(this.state, this.deps.hasApiKey?.() ?? Boolean(this.deps.config.steamApiKey))
    this.engine.start()
  }

  /** 幂等卸载：先停主循环，再取消会话/成就/游戏库任务，最后等待落库。 */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping
    this.stopping = (async () => {
      if (this.started) await this.engine.stop()
      await this.sessions.tasks.cancelAll()
      await this.achievements.cancelAll?.()
      await this.deps.stopOwnedGames?.()
      await this.persistence.whenIdle()
      this.started = false
    })()
    return this.stopping
  }
}
