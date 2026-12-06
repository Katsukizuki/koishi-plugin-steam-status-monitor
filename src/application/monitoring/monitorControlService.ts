/**
 * 群监控启停、静默水合、成就开关。不负责名单增删（那是 MonitorAdminService）。
 *
 * 对应原插件 src/application/services/monitor_control.py。返回值里的 code 与用户可见文案逐字沿用。
 */
import type { Clock } from '../ports/clock.js'
import type { AchievementRuntime } from '../ports/achievements.js'
import { pyStr, pyTruthy } from '../../domain/pyCompat.js'
import { isSendableTarget, isValidGroupId } from '../../domain/notifyTarget.js'
import type { NotifyTarget } from '../../domain/notifyTarget.js'
import type { PlayerSnapshot } from '../../domain/types.js'
import type { PersistenceCoordinator } from '../persistence/persistenceCoordinator.js'
import type { MonitorState } from '../state/monitorState.js'
import type { SessionService } from './sessionService.js'

const UNKNOWN_GAME_NAME = '未知游戏'

export interface MonitorControlResult {
  ok: boolean
  code: string
  message: string
}

export interface MonitorControlDeps {
  state: MonitorState
  persistence: Pick<PersistenceCoordinator, 'saveSwitches' | 'saveNotifyTargets'>
  sessions: Pick<SessionService, 'handle'>
  achievements: AchievementRuntime
  hasApiKey: () => boolean
  clock: Clock
  steam: { fetchPlayerStatusesBatch(steamIds: readonly string[]): Promise<Map<string, PlayerSnapshot>> }
}

export class MonitorControlService {
  private readonly deps: MonitorControlDeps

  constructor(deps: MonitorControlDeps) {
    this.deps = deps
  }

  /** 开关成就推送并立即落库。 */
  async setAchievement(groupId: string, enabled: boolean): Promise<MonitorControlResult> {
    this.deps.state.groupAchievementEnabled.set(groupId, enabled)
    await this.deps.persistence.saveSwitches()
    return enabled
      ? { ok: true, code: 'achievement_on', message: '已为本群开启Steam成就推送。' }
      : { ok: true, code: 'achievement_off', message: '已为本群关闭Steam成就推送。' }
  }

  /** 彻底关闭本群监控：停止轮询、清掉待发通知、取消本群的成就轮询。 */
  async stop(groupId: string): Promise<MonitorControlResult> {
    const state = this.deps.state
    state.groupMonitorEnabled.set(groupId, false)
    state.runningGroups.delete(groupId)
    await this.deps.persistence.saveSwitches()
    state.nextPollTime.delete(groupId)
    state.pendingNotifications.delete(groupId)
    this.deps.achievements.cancelTasks({ groupId })
    return {
      ok: true,
      code: 'stopped',
      message: '已为本群彻底关闭Steam监控，轮询已停止。使用 /steam on 可重新启动。',
    }
  }

  /** addid 自动启动：开开关并加入运行集合，不水合。已在运行则返回 false。 */
  ensureRunning(groupId: string, notifyTarget: NotifyTarget | null = null): boolean {
    const state = this.deps.state
    if (state.runningGroups.has(groupId)) return false
    state.groupMonitorEnabled.set(groupId, true)
    state.runningGroups.add(groupId)
    if (notifyTarget) {
      state.notifyTargets.set(groupId, notifyTarget)
      void this.deps.persistence.saveNotifyTargets()
    }
    if (!state.groupLastStates.has(groupId)) state.groupLastStates.set(groupId, new Map())
    return true
  }

  /** 启动本群监控：先取一次全员状态建立基线（不推送），再开始轮询。 */
  async start(groupId: string, notifyTarget: NotifyTarget | null = null): Promise<MonitorControlResult> {
    const state = this.deps.state
    if (!isValidGroupId(groupId)) {
      return { ok: false, code: 'invalid_group', message: '请在群聊中使用该命令，私聊无法启动群监控。' }
    }
    state.groupMonitorEnabled.set(groupId, true)
    await this.deps.persistence.saveSwitches()
    if (!this.deps.hasApiKey()) {
      return {
        ok: false,
        code: 'missing_api_key',
        message: '未配置 Steam API Key，请先在插件配置中填写 steam_api_key。',
      }
    }
    const steamIds = state.steamIdsOf(groupId)
    if (steamIds.length === 0 || !steamIds.some((sid) => sid.trim() !== '')) {
      return {
        ok: false,
        code: 'empty_watchlist',
        message:
          '未设置监控的 SteamID 列表，请先在插件配置中填写 steam_ids，或使用 /steam addid [SteamID] 添加要监控的玩家。',
      }
    }
    if (state.runningGroups.has(groupId)) {
      return { ok: false, code: 'already_running', message: '本群Steam监控已在运行。' }
    }
    state.runningGroups.add(groupId)
    if (notifyTarget) {
      state.notifyTargets.set(groupId, notifyTarget)
      void this.deps.persistence.saveNotifyTargets()
    }
    if (!state.groupLastStates.has(groupId)) state.groupLastStates.set(groupId, new Map())

    const statusMap = await this.deps.steam.fetchPlayerStatusesBatch(steamIds)
    const now = this.deps.clock.nowSeconds()
    for (const sid of steamIds) {
      const status = statusMap.get(sid)
      if (!status) continue
      state.ensureLastStates(groupId).set(sid, status)
      await this.deps.sessions.handle(groupId, sid, status.gameid ?? null, now, {
        playerName: pyTruthy(status.name) ? pyStr(status.name) : sid,
        currentGameName: pyTruthy(status.gameextrainfo) ? pyStr(status.gameextrainfo) : UNKNOWN_GAME_NAME,
        status,
        skipPush: true,
      })
    }
    return { ok: true, code: 'started', message: '本群Steam状态监控启动完成喔！ヾ(≧ω≦)ゞ' }
  }
}

/** 指令层用它判断会话能否作为投递目标记录下来。 */
export { isSendableTarget }
