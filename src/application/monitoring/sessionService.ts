/**
 * 一局游戏的唯一应用层入口：推进状态机、记账、发事件。
 *
 * 对应原插件 src/application/services/session_service.py。状态机本身在 domain/monitoring/session.ts，
 * 这里只负责：每个 (群, 玩家) 一把锁、维护会话与展示信息、把事件分派给记账 / 通知 / 成就 / 波动提示。
 *
 * 与原实现的差别：
 * - 记账走 PlayRecorder 端口（真实实现是 RankingService），不再 getattr 探测插件方法；
 * - 成就相关能力走 AchievementHooks 端口，未启用时传 null；
 * - 后台任务统一登记在 BackgroundTasks 里，卸载时可整体取消。
 */
import type { Logger } from '../../infrastructure/logging/logger.js'
import { formatError } from '../../infrastructure/logging/redact.js'
import { pyStr, pyTruthy } from '../../domain/pyCompat.js'
import type { PlayerSnapshot } from '../../domain/types.js'
import { formatPlayDuration } from '../../domain/format/status.js'
import { shouldSkipGame } from '../../domain/monitoring/gameFilter.js'
import { applySession, durationMinOf } from '../../domain/monitoring/session.js'
import type { PlayingSession, SessionEvent, SessionMeta } from '../../domain/monitoring/session.js'
import { inQuietHours } from '../../domain/quietHours.js'
import type { NotifyTarget } from '../../domain/notifyTarget.js'
import { BackgroundTasks, KeyedMutex } from '../support/async.js'
import type { NotificationItem } from '../state/notificationItem.js'
import { sessionKey } from '../state/monitorState.js'
import type { MonitorState } from '../state/monitorState.js'
import type { SessionDump, SessionDumpEntry } from '../ports/store.js'

const UNKNOWN_GAME_NAME = '未知游戏'
/** 每群提前取封面的最近游戏个数。 */
const RECENT_GAMES_LIMIT = 8
/** 网络波动提示的文案（直发纯文本）。 */
export const FLUCTUATION_TEXT = (name: string, gameName: string): string =>
  `📡 网络波动：${name} 在游玩 ${gameName} 时重启游戏/网络波动了`

export interface SessionSettings {
  enableGameStartNotify: boolean
  enableGameEndNotify: boolean
  enableAchievementPoll: boolean
  enableNetworkFluctuationNotify: boolean
  notifyQuietHours: string
  gameFilterMode: string
  gameFilterIds: string
}

/** 一局结束时的记账。原实现在有 ranking_service 时走它，否则回退到插件的 _record_playtime / _record_session。 */
export interface PlayRecorder {
  recordClosed(
    sid: string,
    gameid: string,
    gameName: string,
    startedAt: number,
    endedAt: number | null,
    durationMin: number,
    groupId: string,
  ): void
}

/** 成就模块提供给会话服务的钩子；成就轮询关闭时传 null。 */
export interface AchievementHooks {
  /**
   * 会话处于 playing 且本次不是静默基线时调用：拉一次成就快照并启动周期轮询；
   * 该 (群, 玩家, 游戏) 已有任务时什么都不做（同一局里会被调用不止一次）。
   */
  ensurePoll(groupId: string, sid: string, gameid: string, playerName: string, gameName: string): Promise<void>
  /**
   * 一局结束：停掉该游戏的轮询、清掉已解锁成就的缓存，
   * 并返回结束瞬间留存的旧快照（作为延迟补偿的对比基准）。
   */
  onSessionClosed(groupId: string, sid: string, gameid: string): unknown[] | null
  /** 延迟补偿检查：由成就模块自己决定何时、以何种方式执行。 */
  delayedFinalCheck(
    groupId: string,
    sid: string,
    gameid: string,
    playerName: string,
    gameName: string,
    snapshot: unknown[] | null,
  ): void
}

export interface SessionServiceOptions {
  state: MonitorState
  settings: () => SessionSettings
  logger: Logger
  recorder: PlayRecorder
  /** 通知入队（对应 enqueue_notifications）。 */
  enqueue: (groupId: string, items: NotificationItem[]) => void
  /** 该玩家在该群事件下的投递目标（对应 _get_notify_sessions）。 */
  getNotifyTargets: (groupId: string, sid: string) => NotifyTarget[]
  /** 直发一条纯文本（网络波动提示）。 */
  sendText: (target: NotifyTarget, text: string) => Promise<void>
  /** 结束卡的小贴士文案（domain/sessionQuit.ts 的 endGameTip）。 */
  endGameTip: (durationMin: number) => string
  achievements?: AchievementHooks | null
  background?: BackgroundTasks
}

export interface HandleOptions {
  playerName?: string
  currentGameName?: string
  status?: PlayerSnapshot | null
  skipPush?: boolean
}

export interface HandleResult {
  session: PlayingSession | null
  events: readonly SessionEvent[]
}

const keyParts = (key: string): [string, string] => {
  const index = key.indexOf('\u0000')
  return [key.slice(0, index), key.slice(index + 1)]
}

export class SessionService {
  private readonly state: MonitorState
  private readonly settings: () => SessionSettings
  private readonly logger: Logger
  private readonly recorder: PlayRecorder
  private readonly enqueue: (groupId: string, items: NotificationItem[]) => void
  private readonly getNotifyTargets: (groupId: string, sid: string) => NotifyTarget[]
  private readonly sendText: (target: NotifyTarget, text: string) => Promise<void>
  private readonly endGameTip: (durationMin: number) => string
  private readonly achievements: AchievementHooks | null
  private readonly background: BackgroundTasks
  private readonly locks = new KeyedMutex()

  constructor(options: SessionServiceOptions) {
    this.state = options.state
    this.settings = options.settings
    this.logger = options.logger
    this.recorder = options.recorder
    this.enqueue = options.enqueue
    this.getNotifyTargets = options.getNotifyTargets
    this.sendText = options.sendText
    this.endGameTip = options.endGameTip
    this.achievements = options.achievements ?? null
    this.background = options.background ?? new BackgroundTasks({ onError: (error) => this.logger.error(`[会话] 后台任务异常: ${formatError(error)}`) })
  }

  /** 后台任务登记处（波动提示、成就轮询等），卸载时由宿主统一取消。 */
  get tasks(): BackgroundTasks {
    return this.background
  }

  get(groupId: string, sid: string): PlayingSession | null {
    return this.state.sessions.get(sessionKey(pyStr(groupId), pyStr(sid))) ?? null
  }

  /** 该玩家正在玩（或正在确认退出）指定游戏的开始时刻；不在玩则 null。 */
  startedAt(groupId: string, sid: string, gameid?: unknown): number | null {
    const session = this.get(groupId, sid)
    if (session && (session.state === 'playing' || session.state === 'confirming_exit')) {
      if (gameid === null || gameid === undefined || pyStr(gameid) === pyStr(session.gameid)) return session.startedAt
    }
    return null
  }

  /** 用一次观测推进会话；在同一把锁内完成状态迁移、事件分派与成就轮询登记。 */
  handle(groupId: string, sid: string, observedGameid: unknown, now: number, options: HandleOptions = {}): Promise<HandleResult> {
    const key = sessionKey(pyStr(groupId), pyStr(sid))
    const skipPush = options.skipPush ?? false
    return this.locks.run(key, async () => {
      const current = this.state.sessions.get(key) ?? null
      const applied = applySession(
        current,
        { steamid: pyStr(sid), group_id: pyStr(groupId), gameid: observedGameid },
        Math.trunc(now),
        { sid: pyStr(sid), groupId: pyStr(groupId) },
      )
      this.store(groupId, sid, applied.session)
      for (const event of applied.events) {
        await this.dispatch(event, options, skipPush)
      }
      const next = applied.session
      if (next && next.state === 'playing' && !skipPush) {
        await this.ensureAchievementPoll(next, options.playerName ?? '', options.currentGameName ?? UNKNOWN_GAME_NAME)
      }
      if (applied.events.length) this.state.dataDirty = true
      return { session: next, events: applied.events }
    })
  }

  /** 结算到期的“确认退出”：到达截止时刻的会话在这一刻被关闭并发出结束通知。 */
  async tickDue(now: number): Promise<void> {
    const due = [...this.state.sessions]
      .filter(([, session]) => session.state === 'confirming_exit' && session.exitDeadline !== null && Math.trunc(now) >= session.exitDeadline!)
      .map(([key]) => key)
    for (const key of due) {
      const [groupId, sid] = keyParts(key)
      await this.locks.run(key, async () => {
        // 双重检查：锁内再次确认会话状态未变
        const current = this.state.sessions.get(key)
        if (!current || current.state !== 'confirming_exit') return
        const applied = applySession(current, { steamid: sid, group_id: groupId, gameid: null }, Math.trunc(now), { sid, groupId })
        this.store(groupId, sid, applied.session)
        for (const event of applied.events) {
          if (event.kind === 'closed') this.applyClosed(event, false)
        }
        if (applied.events.length) this.state.dataDirty = true
      })
    }
  }

  /** 群被删除：丢弃该群全部会话。 */
  discardGroup(groupId: string): void {
    const gid = pyStr(groupId)
    for (const key of [...this.state.sessions.keys()]) {
      if (keyParts(key)[0] === gid) {
        this.state.sessions.delete(key)
        this.state.sessionMeta.delete(key)
      }
    }
  }

  /** 玩家被彻底移除：丢弃其在所有群的会话。 */
  discardPlayer(steamId: string): void {
    const sid = pyStr(steamId)
    for (const key of [...this.state.sessions.keys()]) {
      if (keyParts(key)[1] === sid) {
        this.state.sessions.delete(key)
        this.state.sessionMeta.delete(key)
      }
    }
  }

  /** 导出未关闭的会话（闭着的不导出），对应原实现的 dump()。 */
  dump(): SessionDump {
    const payload: SessionDump = new Map()
    for (const [key, session] of this.state.sessions) {
      if (session.state === 'closed') continue
      const [groupId, sid] = keyParts(key)
      const meta = this.state.sessionMeta.get(key)
      const item: SessionDumpEntry = {
        sid: session.sid,
        gameid: session.gameid,
        startedAt: session.startedAt,
        state: session.state,
        groupId: session.groupId,
        exitDeadline: session.exitDeadline,
        exitedAt: session.exitedAt,
        closedAt: session.closedAt,
        playerName: meta?.playerName ?? '',
        gameName: meta?.gameName ?? '',
        avatarUrl: meta?.avatarUrl ?? null,
      }
      let sids = payload.get(groupId)
      if (!sids) {
        sids = new Map()
        payload.set(groupId, sids)
      }
      sids.set(sid, item)
    }
    return payload
  }

  /** 从导出的数据恢复会话；closed 的与缺字段的条目被忽略。对应原实现的 load()。 */
  load(payload: SessionDump | null | undefined): void {
    this.state.sessions.clear()
    this.state.sessionMeta.clear()
    if (!payload) return
    for (const [groupId, sids] of payload) {
      if (!sids) continue
      for (const [sid, item] of sids) {
        if (!item) continue
        const state = pyTruthy(item.state) ? item.state : 'playing'
        if (state === 'closed') continue
        const session: PlayingSession = {
          sid: pyTruthy(item.sid) ? pyStr(item.sid) : sid,
          gameid: pyTruthy(item.gameid) ? pyStr(item.gameid) : '',
          startedAt: pyTruthy(item.startedAt) ? Math.trunc(Number(item.startedAt)) : 0,
          state,
          groupId: pyTruthy(item.groupId) ? pyStr(item.groupId) : pyStr(groupId),
          exitDeadline: item.exitDeadline ?? null,
          exitedAt: item.exitedAt ?? null,
          closedAt: item.closedAt ?? null,
        }
        if (!session.gameid || !session.startedAt) continue
        this.store(groupId, sid, session)
        this.state.sessionMeta.set(sessionKey(pyStr(groupId), sid), {
          playerName: pyTruthy(item.playerName) ? pyStr(item.playerName) : pyStr(sid),
          gameName: pyTruthy(item.gameName) ? pyStr(item.gameName) : UNKNOWN_GAME_NAME,
          avatarUrl: item.avatarUrl ?? undefined,
        })
      }
    }
  }

  private store(groupId: string, sid: string, session: PlayingSession | null): void {
    const key = sessionKey(pyStr(groupId), pyStr(sid))
    if (!session || session.state === 'closed') this.state.sessions.delete(key)
    else this.state.sessions.set(key, session)
  }

  private skipGame(gameid: unknown): boolean {
    const { gameFilterMode, gameFilterIds } = this.settings()
    return shouldSkipGame({ gameFilterMode, gameFilterIds }, gameid)
  }

  private async dispatch(event: SessionEvent, options: HandleOptions, skipPush: boolean): Promise<void> {
    if (event.kind === 'closed') {
      this.applyClosed(event, skipPush)
      return
    }
    if (event.kind === 'started') {
      const session = event.session
      const status = options.status ?? null
      this.state.sessionMeta.set(sessionKey(session.groupId, session.sid), {
        playerName: pyTruthy(options.playerName) ? options.playerName! : session.sid,
        gameName: pyTruthy(options.currentGameName) ? options.currentGameName! : UNKNOWN_GAME_NAME,
        avatarUrl: (status?.avatarfull ?? null) || (status?.avatar ?? null) || undefined,
      })
      this.onStarted(session, options, skipPush)
      return    }
    this.onResumed(event.session, options.playerName ?? '', skipPush)
  }

  private applyClosed(event: SessionEvent, skipPush: boolean): void {
    const session = event.session
    this.onClosed(session, skipPush)
    this.state.sessionMeta.delete(sessionKey(session.groupId, session.sid))
  }

  private onClosed(session: PlayingSession, skipPush: boolean): void {
    const state = this.state
    const key = sessionKey(session.groupId, session.sid)
    const meta: Partial<SessionMeta> = state.sessionMeta.get(key) ?? {}
    const gameName = pyTruthy(meta.gameName) ? meta.gameName! : UNKNOWN_GAME_NAME
    const playerName = pyTruthy(meta.playerName) ? meta.playerName! : session.sid
    const durationMin = durationMinOf(session)
    this.recorder.recordClosed(
      session.sid,
      session.gameid,
      gameName,
      session.startedAt,
      session.exitedAt ?? session.closedAt,
      durationMin,
      session.groupId,
    )

    let quitTimes = state.groupLastQuitTimes.get(session.groupId)
    if (!quitTimes) {
      quitTimes = new Map()
      state.groupLastQuitTimes.set(session.groupId, quitTimes)
    }
    let playerQuits = quitTimes.get(session.sid)
    if (!playerQuits) {
      playerQuits = new Map()
      quitTimes.set(session.sid, playerQuits)
    }
    playerQuits.set(session.gameid, Math.trunc(session.closedAt ?? session.exitedAt ?? 0))

    // 结束瞬间捕获旧成就快照，传给延迟补偿作为对比基准
    const snapshot = this.achievements?.onSessionClosed(session.groupId, session.sid, session.gameid) ?? null

    const monitorOn = state.isMonitorEnabled(session.groupId)
    const settings = this.settings()
    if (!skipPush && monitorOn && !this.skipGame(session.gameid) && settings.enableGameEndNotify) {
      const lastState = state.groupLastStates.get(session.groupId)?.get(session.sid) ?? null
      this.enqueue(session.groupId, [
        {
          type: 'end',
          name: playerName,
          game: gameName,
          durationStr: formatPlayDuration(durationMin),
          sid: session.sid,
          gameid: session.gameid,
          quitTime: session.exitedAt ?? session.closedAt,
          durationMin,
          avatarUrl: meta.avatarUrl || lastState?.avatarfull || lastState?.avatar || null,
          tipText: this.endGameTip(durationMin),
        },
      ])
    }
    if (!skipPush && monitorOn) {
      this.achievements?.delayedFinalCheck(session.groupId, session.sid, session.gameid, playerName, gameName, snapshot)
    }
  }

  private onStarted(session: PlayingSession, options: HandleOptions, skipPush: boolean): void {
    const state = this.state
    const recent = state.ensureRecentGames(session.groupId)
    if (!recent.includes(session.gameid)) {
      recent.push(session.gameid)
      if (recent.length > RECENT_GAMES_LIMIT) recent.shift()
    }
    const monitorOn = state.isMonitorEnabled(session.groupId)
    const playerName = options.playerName ?? ''
    const gameName = options.currentGameName ?? ''
    if (!skipPush && monitorOn && !this.skipGame(session.gameid) && this.settings().enableGameStartNotify) {
      this.enqueue(session.groupId, [
        {
          type: 'start',
          name: pyTruthy(playerName) ? playerName : session.sid,
          game: pyTruthy(gameName) ? gameName : UNKNOWN_GAME_NAME,
          sid: session.sid,
          gameid: session.gameid,
          status: options.status ?? {},
          startAt: session.startedAt,
        },
      ])
    }
  }

  private async ensureAchievementPoll(session: PlayingSession, playerName: string, gameName: string): Promise<void> {
    if (!this.settings().enableAchievementPoll) return
    if (this.skipGame(session.gameid)) return
    if (!this.achievements) return
    await this.achievements.ensurePoll(session.groupId, session.sid, session.gameid, playerName, gameName)
  }

  private onResumed(session: PlayingSession, playerName: string, skipPush: boolean): void {
    const settings = this.settings()
    if (skipPush || !settings.enableNetworkFluctuationNotify) return
    // 静默时段：波动提示同样不推，避免夜间反复响铃
    if (inQuietHours(settings.notifyQuietHours)) return
    // 黑白名单过滤：与游戏开始 / 结束播报一致
    if (this.skipGame(session.gameid)) return
    const targets = this.getNotifyTargets(session.groupId, session.sid)
    if (!targets.length) return
    const meta = this.state.sessionMeta.get(sessionKey(session.groupId, session.sid))
    const gameName = (pyTruthy(meta?.gameName) ? meta!.gameName! : null) || session.gameid
    const name = pyTruthy(playerName) ? playerName : session.sid
    const text = FLUCTUATION_TEXT(name, gameName)
    this.background.spawn(async () => {
      for (const target of targets) {
        try {
          await this.sendText(target, text)
        } catch {
          // 单个目标失败不影响其它目标（与原实现一致，静默忽略）
        }
      }
    }, 'fluctuation')
  }
}
