/**
 * 轮询检测玩家状态变更并推送通知（分群，每次处理一个玩家）。
 *
 * 对应原插件 src/application/services/status_change_tracking.py 的 check_status_change：
 * 推进会话、刷新状态基线、计算下次轮询时刻、交给 PresenceTracker 跟踪在线状态，
 * 返回精简的日志行（不直接打日志）。
 *
 * 必须由调用方传入本轮批量结果；缺失则跳过，不再单查。
 */
import type { Clock } from '../ports/clock.js'
import { pyStr, pyTruthy } from '../../domain/pyCompat.js'
import type { PlayerSnapshot } from '../../domain/types.js'
import { formatPlayerStatus } from '../../domain/format/status.js'
import { calculatePollSchedule, parsePollIntervals } from '../../domain/monitoring/polling.js'
import type { SessionService } from './sessionService.js'
import type { PresenceSettings, PresenceTracker } from './presenceTracker.js'
import type { MonitorState } from '../state/monitorState.js'

const UNKNOWN_GAME_NAME = '未知游戏'

/** statusOverride 的“未传入”标记：对应原实现的 _STATUS_UNSET。 */
export const STATUS_UNSET: unique symbol = Symbol('statusOverride unset')

export interface StatusChangeSettings extends PresenceSettings {
  fixedPollInterval: number
  smartPollIntervals: string
}

export interface StatusChangeTrackerOptions {
  state: MonitorState
  settings: () => StatusChangeSettings
  clock: Clock
  steam: { getChineseGameName(gameid: unknown, fallbackName?: string | null): Promise<string> }
  sessionService: SessionService
  presence: PresenceTracker
  /** 每轮检测结束后请求落盘（内部节流，对应 _save_persistent_data()）。 */
  requestSave: () => void
}

export interface CheckStatusChangeOptions {
  singleSid?: string | null
  statusOverride?: PlayerSnapshot | null | typeof STATUS_UNSET
  skipPush?: boolean
}

export class StatusChangeTracker {
  private readonly options: StatusChangeTrackerOptions

  constructor(options: StatusChangeTrackerOptions) {
    this.options = options
  }

  async checkStatusChange(groupId: string, options: CheckStatusChangeOptions = {}): Promise<string | null> {
    const { state, settings } = this.options
    const now = Math.trunc(this.options.clock.nowSeconds())
    let skipPush = options.skipPush ?? false
    // 插件重启后首次初始化期间：该群状态若是“停止期间遗留的旧数据”，本次检测到的变化
    // 是停止期间累积的历史，跳过推送，只更新状态基线，避免重载后刷屏。
    if (state.startupStaleGroups.get(groupId) ?? false) skipPush = true
    if (!state.isMonitorEnabled(pyStr(groupId))) skipPush = true

    const singleSid = options.singleSid ?? null
    const steamIds = pyTruthy(singleSid) ? [singleSid as string] : state.steamIdsOf(groupId)
    const lastStates = state.ensureLastStates(groupId)
    const override = options.statusOverride === undefined ? STATUS_UNSET : options.statusOverride
    const configured = parsePollIntervals(settings().smartPollIntervals)
    const logs: string[] = []

    for (const sid of steamIds) {
      // 检测循环只消费本轮批量结果；没有覆盖值就跳过，禁止打网单查。
      if (!pyTruthy(singleSid) || override === STATUS_UNSET) {
        logs.push(`${sid}: 获取失败`)
        continue
      }
      const status = override
      if (!status) {
        logs.push(`${sid}: 获取失败`)
        continue
      }
      const currentGameid = status.gameid ?? null
      const currentGame = status.gameextrainfo ?? null
      const currentGameName = pyTruthy(currentGameid)
        ? await this.options.steam.getChineseGameName(currentGameid, currentGame)
        : pyTruthy(currentGame)
          ? pyStr(currentGame)
          : ''
      const playerName = state.displayNameOf(sid, status.name ?? null)
      const previous = lastStates.get(sid) ?? null

      // 原实现丢弃 handle 的返回值；这里的返回值带着本轮产生的会话事件，上线推送要据此判断“本轮是否刚开局”。
      const handled = await this.options.sessionService.handle(groupId, sid, currentGameid, now, {
        playerName,
        currentGameName: currentGameName || UNKNOWN_GAME_NAME,
        status,
        skipPush,
      })

      lastStates.set(sid, status)
      const nextPoll = state.ensureNextPoll(groupId)
      const { intervalSeconds, label } = calculatePollSchedule({
        now,
        gameid: currentGameid,
        personastate: status.personastate,
        lastlogoff: status.lastlogoff,
        fixedInterval: settings().fixedPollInterval,
        intervals: configured,
      })
      const intervalMin = Math.floor(intervalSeconds / 60)
      let nextTime = (Math.floor(now / 60) + Math.max(1, Math.floor((intervalSeconds + 59) / 60))) * 60
      if (intervalMin >= 1 && configured.slice(1).includes(intervalMin)) {
        nextTime = (Math.floor(Math.floor(now / 60) / intervalMin) + 1) * intervalMin * 60
      }
      nextPoll.set(sid, nextTime)

      // presence 跟踪必须在 nextPoll 写入之后：防抖待定要钳制复查轮询，放在前面会被自然调度值覆盖。
      this.options.presence.track(groupId, sid, previous, status, handled.events, playerName, now, skipPush, nextPoll)

      logs.push(
        formatPlayerStatus({
          name: playerName,
          gameName: currentGameName,
          gameid: currentGameid,
          personastate: status.personastate,
          lastlogoff: status.lastlogoff,
          now,
          pollLevel: label,
        }),
      )
    }

    state.dataDirty = true
    this.options.requestSave()
    return logs.length ? logs.join('\n') : null
  }
}
