/**
 * 监控名单的管理：增删玩家与群、主监控群与分发路由的关系、QQ / 备注绑定。
 *
 * 对应原插件 src/application/services/monitor_admin.py。核心概念：
 * - 一个 SteamID 只有一个「主监控群」负责轮询；其它群通过「分发路由」（push_group）只接收推送；
 * - 往已有主群的群里再添加同一个 SteamID，会自动变成分发路由；
 * - 删除主群里的玩家时，若有分发路由群，则把其中优先选出的一个晋升为新主群，并迁移它的状态；
 * - 删除玩家 / 群时顺带清理会话、在线状态、成就轮询、绑定与游戏库快照。
 *
 * 与原实现的差别：原实现里同步写文件，这里的方法都是异步的（写数据库），需要 await。
 */
import type { AchievementRuntime } from '../ports/achievements.js'
import type { PlayerBinding } from '../ports/store.js'
import type { Logger } from '../../infrastructure/logging/logger.js'
import { pyIsDigit, pyStr, pyTruthy } from '../../domain/pyCompat.js'
import { isSendableTarget, isValidGroupId } from '../../domain/notifyTarget.js'
import type { NotifyTarget } from '../../domain/notifyTarget.js'
import type { PlayerSnapshot } from '../../domain/types.js'
import type { PersistenceCoordinator } from '../persistence/persistenceCoordinator.js'
import type { MonitorState } from '../state/monitorState.js'
import type { SessionService } from './sessionService.js'

export interface GroupMutationResult {
  changed: boolean
  message: string
}

export interface AddPlayersResult {
  added: string[]
  started: boolean
  message: string
}

/** 游戏库模块在玩家 / 群被移除时需要做的清理；模块未启用时传 null。 */
export interface OwnedGamesCleanup {
  forgetAndFlush(steamId: string): Promise<unknown> | unknown
  pruneOrphans(): Promise<unknown> | unknown
  clearAndFlush(): Promise<void> | void
}

export interface MonitorAdminDeps {
  state: MonitorState
  persistence: Pick<
    PersistenceCoordinator,
    'saveGroups' | 'savePushGroups' | 'saveNotifyTargets' | 'saveSwitches' | 'saveBindings' | 'savePersistentData'
  >
  /** addid 后自动启动监控。 */
  control: { ensureRunning(groupId: string, notifyTarget?: NotifyTarget | null): boolean }
  sessions: Pick<SessionService, 'discardPlayer' | 'discardGroup' | 'load'>
  achievements: AchievementRuntime
  ownedGames: OwnedGamesCleanup | null
  maxGroupSize: number
  logger: Logger
}

export interface BindPlayerOptions {
  qq?: string | null
  nickname?: string | null
}

const join = (items: readonly string[]): string => items.join(', ')
const isSteamId64 = (value: unknown): boolean => {
  const text = pyStr(value)
  return pyIsDigit(text) && text.length === 17
}

export class MonitorAdminService {
  private readonly deps: MonitorAdminDeps

  constructor(deps: MonitorAdminDeps) {
    this.deps = deps
  }

  /** groupId → 主监控的 SteamID 列表。 */
  get groups(): Map<string, string[]> {
    return this.deps.state.groupSteamIds
  }

  get bindings(): Map<string, PlayerBinding> {
    return this.deps.state.bindings
  }

  get maxGroupSize(): number {
    return this.deps.maxGroupSize
  }

  /** 记住该群的投递目标（只有可投递的目标才记录）。 */
  private async rememberNotifyTarget(groupId: string, notifyTarget: NotifyTarget | null): Promise<void> {
    if (!notifyTarget || !isSendableTarget(notifyTarget)) return
    this.deps.state.notifyTargets.set(groupId, notifyTarget)
    await this.deps.persistence.saveNotifyTargets()
  }

  /** 添加单个玩家：已是主监控对象 → 分发路由；否则成为本群的主监控对象。 */
  async addPlayer(groupId: string, steamId: string, notifyTarget: NotifyTarget | null = null): Promise<GroupMutationResult> {
    if (!isValidGroupId(groupId)) return { changed: false, message: 'invalid group_id' }
    const steamIds = this.deps.state.ensureSteamIds(groupId)
    if (steamIds.includes(steamId)) return { changed: false, message: 'already exists' }

    const primaryGroup = this.deps.state.primaryGroupOf(steamId)
    if (primaryGroup !== null && primaryGroup !== groupId) {
      let targets = this.deps.state.pushGroups.get(steamId)
      if (!targets) {
        targets = []
        this.deps.state.pushGroups.set(steamId, targets)
      }
      if (!targets.includes(groupId)) {
        targets.push(groupId)
        await this.deps.persistence.savePushGroups()
        await this.rememberNotifyTarget(groupId, notifyTarget)
        return { changed: true, message: 'added as push group' }
      }
      await this.rememberNotifyTarget(groupId, notifyTarget)
      return { changed: false, message: 'already push group' }
    }

    if (steamIds.length >= this.maxGroupSize) {
      return { changed: false, message: `group limit reached (${this.maxGroupSize})` }
    }
    steamIds.push(steamId)
    await this.deps.persistence.saveGroups()
    return { changed: true, message: 'added as primary monitor' }
  }

  /** 批量添加：逐个 addPlayer，汇总成一段给用户看的说明；首次添加成功的群会自动启动监控。 */
  async addPlayers(
    groupId: string,
    steamIds: readonly string[],
    options: { bindQq?: string | null; bindNickname?: string | null; notifyTarget?: NotifyTarget | null } = {},
  ): Promise<AddPlayersResult> {
    const notifyTarget = options.notifyTarget ?? null
    const bindQq = options.bindQq ?? null
    const bindNickname = options.bindNickname ?? null
    const added: string[] = []
    const pushed: string[] = []
    const already: string[] = []
    const alreadyPushed: string[] = []
    const bindingUpdated: string[] = []
    const pushedPrimaryGroups = new Map<string, string | null>()
    const limit = this.maxGroupSize

    for (const sid of steamIds) {
      const result = await this.addPlayer(groupId, sid, notifyTarget)
      if (result.message === 'already exists') {
        already.push(sid)
        if (bindQq || bindNickname) bindingUpdated.push(sid)
        continue
      }
      if (result.message === 'already push group') {
        alreadyPushed.push(sid)
        pushedPrimaryGroups.set(sid, this.deps.state.primaryGroupOf(sid))
        continue
      }
      if (result.message === 'added as push group') {
        pushed.push(sid)
        pushedPrimaryGroups.set(sid, this.deps.state.primaryGroupOf(sid))
        continue
      }
      if (result.message === 'added as primary monitor') {
        added.push(sid)
        continue
      }
      if (result.message.includes('group limit reached')) break
    }

    if (steamIds.length > 0 && (bindQq || bindNickname)) {
      for (const sid of steamIds) await this.bindPlayer(sid, { qq: bindQq, nickname: bindNickname })
      this.deps.logger.info(
        `[绑定] ${bindQq ? `QQ${pyStr(bindQq)}` : '备注'} -> SteamID ${pyStr(steamIds[steamIds.length - 1])}，备注=${bindNickname ? pyStr(bindNickname) : '无'}`,
      )
    }

    let msg = ''
    if (added.length) msg += `已为本群添加SteamID: ${join(added)}\n`
    const withPrimary = (sid: string): string => {
      const primaryGroup = pushedPrimaryGroups.get(sid)
      return primaryGroup ? `${sid}（主监控群：${primaryGroup}）` : sid
    }
    if (pushed.length) {
      msg +=
        '以下SteamID已被其他群监控，当前群不会重复监控，已自动设置为分发路由（push_group）：' +
        `${pushed.map(withPrimary).join(', ')}\n`
    }
    if (bindingUpdated.length) msg += `以下SteamID已在本群监控，备注/绑定已更新：${join(bindingUpdated)}\n`
    const alreadyPlain = already.filter((sid) => !bindingUpdated.includes(sid))
    if (alreadyPlain.length) msg += `以下SteamID已经在本群监控，无需重复添加：${join(alreadyPlain)}\n`
    if (alreadyPushed.length) {
      msg += `以下SteamID已经是本群的分发路由（push_group），无需重复添加：${alreadyPushed.map(withPrimary).join(', ')}\n`
    }
    const unhandled = steamIds.length - added.length - pushed.length - already.length - alreadyPushed.length
    if (unhandled > 0) msg += `本群监控组人数已达上限（${limit}人），部分ID未添加。\n`

    let started = false
    if (added.length && this.deps.control.ensureRunning(groupId, notifyTarget)) {
      started = true
      msg += '监控已自动启动。\n'
    }
    return { added, started, message: msg.trim() || '未添加任何SteamID。' }
  }

  /** 该 SteamID 的主监控群；没有则 null。 */
  primaryGroupOf(steamId: string): string | null {
    return this.deps.state.primaryGroupOf(steamId)
  }

  /** 绑定：给了 QQ 就写 QQ → SteamID 的记录；只给备注时改写该玩家已有的绑定，没有则建一条“仅备注”记录。 */
  async bindPlayer(steamId: string, options: BindPlayerOptions = {}): Promise<boolean> {
    const qq = options.qq ?? null
    const nickname = options.nickname ?? null
    if (!pyTruthy(qq) && !pyTruthy(nickname)) return false
    const bindings = this.bindings
    const sid = pyStr(steamId)
    if (pyTruthy(qq)) {
      bindings.set(pyStr(qq), { sid, nickname: pyTruthy(nickname) ? pyStr(nickname) : '*' })
    } else {
      let matched = false
      for (const [key, info] of [...bindings]) {
        if (pyStr(info.sid) === sid) {
          bindings.set(key, { ...info, nickname: pyStr(nickname) })
          matched = true
        }
      }
      if (!matched) bindings.set(`__remark:${sid}`, { sid, nickname: pyStr(nickname) })
    }
    await this.deps.persistence.saveBindings()
    return true
  }

  /**
   * 删除当前群与该玩家的关系：分发群只移除自身路由；
   * 主群删除时若有分发路由，则晋升其一为新主群并迁移状态，否则彻底删除该玩家。
   */
  async removePlayer(groupId: string, steamId: string): Promise<GroupMutationResult> {
    const state = this.deps.state
    const persistence = this.deps.persistence
    const targets = state.pushGroups.get(steamId) ?? []
    const directOwner = state.primaryGroupOf(steamId)

    // 场景 1：删除分发路由——仅移除自身路由，保留主群监控
    if (pyStr(groupId) !== pyStr(directOwner)) {
      if (!targets.some((target) => pyStr(target) === pyStr(groupId))) {
        return { changed: false, message: 'player not found' }
      }
      const left = targets.filter((target) => pyStr(target) !== pyStr(groupId))
      if (left.length) state.pushGroups.set(steamId, left)
      else state.pushGroups.delete(steamId)
      await persistence.savePushGroups()
      return { changed: true, message: 'removed push route' }
    }

    // 场景 2：删除主群监控——存在分发路由时晋升其一为新主群
    if (targets.length) {
      const newPrimary = this.selectPromotionCandidate(targets)
      this.deps.logger.info(`[状态晋升] SteamID ${steamId} 主群 ${groupId} 删除，晋升 ${newPrimary} 为新主群`)

      this.deps.state.ensureSteamIds(newPrimary).push(steamId)
      const remaining = targets.filter((target) => target !== newPrimary)
      if (remaining.length) state.pushGroups.set(steamId, remaining)
      else state.pushGroups.delete(steamId)

      this.migrateStateData(groupId, newPrimary, steamId)

      const left = (state.groupSteamIds.get(groupId) ?? []).filter((sid) => sid !== steamId)
      if (left.length) {
        state.groupSteamIds.set(groupId, left)
      } else {
        await this.retireEmptyGroup(groupId)
      }

      // 状态迁移与清理已发生，强制落盘避免异常退出前丢失
      await persistence.saveGroups()
      await persistence.savePushGroups()
      await persistence.savePersistentData(true)
      return {
        changed: true,
        message: `removed primary monitor, promoted ${newPrimary} as new primary`,
      }
    }

    // 场景 3：没有分发路由——从所有群里彻底删除
    for (const owner of [...state.groupSteamIds.keys()]) {
      const left = (state.groupSteamIds.get(owner) ?? []).filter((sid) => sid !== steamId)
      if (left.length) {
        state.groupSteamIds.set(owner, left)
      } else {
        await this.retireEmptyGroup(owner)
      }
    }
    state.pushGroups.delete(steamId)
    await persistence.saveGroups()
    await persistence.savePushGroups()
    this.deps.sessions.discardPlayer(steamId)
    await this.clearRuntimeState(steamId)
    await this.removeBindings(steamId)
    if (this.deps.ownedGames) await this.deps.ownedGames.forgetAndFlush(steamId)
    return { changed: true, message: 'removed primary monitor and all push routes' }
  }

  /** 从分发路由群中选择晋升候选：优先选择已启动监控的群，否则取第一个。 */
  private selectPromotionCandidate(targets: readonly string[]): string {
    for (const target of targets) {
      if (this.deps.state.runningGroups.has(target)) return target
    }
    return targets[0]!
  }

  /** 把某玩家的状态基线、退出时间与轮询时刻从原主群迁到新主群；原主群的空表一并清掉。 */
  private migrateStateData(oldGroup: string, newGroup: string, steamId: string): void {
    const state = this.deps.state
    const move = <T>(mapping: Map<string, Map<string, T>>, label: string): void => {
      const oldEntries = mapping.get(oldGroup)
      if (!oldEntries || !oldEntries.has(steamId)) return
      const value = oldEntries.get(steamId) as T
      oldEntries.delete(steamId)
      if (!oldEntries.size) mapping.delete(oldGroup)
      let target = mapping.get(newGroup)
      if (!target) {
        target = new Map()
        mapping.set(newGroup, target)
      }
      target.set(steamId, value)
      this.deps.logger.info(`[状态晋升] 迁移 ${label}: ${oldGroup}[${steamId}] -> ${newGroup}[${steamId}]`)
    }
    move(state.groupLastStates as Map<string, Map<string, PlayerSnapshot>>, 'group_last_states')
    move(state.groupLastQuitTimes, 'group_last_quit_times')
    move(state.nextPollTime, 'next_poll_time')
  }

  /** 群里已经没有任何玩家：停止它的轮询，并清掉开关与投递目标。 */
  private async retireEmptyGroup(groupId: string): Promise<void> {
    const state = this.deps.state
    state.groupSteamIds.delete(groupId)
    state.runningGroups.delete(groupId)
    state.groupMonitorEnabled.delete(groupId)
    state.notifyTargets.delete(groupId)
    await this.deps.persistence.saveNotifyTargets()
    await this.deps.persistence.saveSwitches()
  }

  /** 清掉某玩家的全部运行时状态（所有群的基线、待发通知、在线状态、成就缓存）。 */
  private async clearRuntimeState(steamId: string): Promise<void> {
    const state = this.deps.state
    for (const mapping of [state.groupLastStates, state.groupLastQuitTimes, state.nextPollTime]) {
      for (const groupId of [...mapping.keys()]) {
        const inner = mapping.get(groupId)!
        inner.delete(steamId)
        if (!inner.size) mapping.delete(groupId)
      }
    }
    for (const groupId of [...state.pendingNotifications.keys()]) {
      const kept = state
        .pendingNotifications.get(groupId)!
        .filter((item) => pyStr(item.sid !== undefined ? item.sid : (item.steamid !== undefined ? item.steamid : '')) !== steamId)
      if (kept.length) state.pendingNotifications.set(groupId, kept)
      else state.pendingNotifications.delete(groupId)
    }
    state.presenceOnlineSince.delete(steamId)
    state.presencePendingOffline.delete(steamId)
    state.presenceSettledOfflineAt.delete(steamId)
    this.deps.achievements.forget({ steamId })
    await this.deps.persistence.savePersistentData(true)
  }

  private async removeBindings(steamId: string): Promise<void> {
    const bindings = this.bindings
    const removed = [...bindings].filter(([, info]) => pyStr(info.sid) === steamId).map(([key]) => key)
    for (const key of removed) bindings.delete(key)
    if (removed.length) await this.deps.persistence.saveBindings()
  }

  /** 新建一个空的监控群。 */
  async addGroup(groupId: string): Promise<GroupMutationResult> {
    if (!isValidGroupId(groupId)) return { changed: false, message: 'invalid group_id' }
    if (this.groups.has(groupId)) return { changed: false, message: 'already exists' }
    this.groups.set(groupId, [])
    await this.deps.persistence.saveGroups()
    return { changed: true, message: '' }
  }

  /** 把本群加入某 SteamID 的联动推送组（该 SteamID 必须已有主监控群）。 */
  async addPushRoute(groupId: string, steamId: string, notifyTarget: NotifyTarget | null = null): Promise<GroupMutationResult> {
    if (!isValidGroupId(groupId)) return { changed: false, message: '请在群聊中使用该命令，私聊无法设置联动推送。' }
    if (!isSteamId64(steamId)) return { changed: false, message: 'SteamID无效（需为64位数字串，17位）' }
    const primaryGroup = this.primaryGroupOf(pyStr(steamId))
    if (primaryGroup === null) {
      return { changed: false, message: '未找到已轮询该SteamID的主群，请先在任一群添加并开启监控。' }
    }
    if (primaryGroup === groupId) {
      return { changed: false, message: '本群已是该SteamID的主监控群，无需重复加入推送组。' }
    }
    let targets = this.deps.state.pushGroups.get(steamId)
    if (!targets) {
      targets = []
      this.deps.state.pushGroups.set(steamId, targets)
    }
    const already = targets.includes(groupId)
    if (!already) {
      targets.push(groupId)
      await this.deps.persistence.savePushGroups()
    }
    await this.rememberNotifyTarget(groupId, notifyTarget)
    if (already) return { changed: false, message: '本群已在该SteamID的推送组中。' }
    return { changed: true, message: `本群已加入SteamID ${steamId} 的联动推送组。` }
  }

  async removePushRoute(groupId: string, steamId: string, options: { explicitTarget?: boolean } = {}): Promise<GroupMutationResult> {
    if (!isSteamId64(steamId)) return { changed: false, message: 'SteamID无效（需为64位数字串，17位）' }
    const targets = this.deps.state.pushGroups.get(steamId) ?? []
    if (!targets.includes(groupId)) {
      return { changed: false, message: `群 ${groupId} 未在 SteamID ${steamId} 的推送组中。` }
    }
    const left = targets.filter((target) => target !== groupId)
    if (left.length) this.deps.state.pushGroups.set(steamId, left)
    else this.deps.state.pushGroups.delete(steamId)
    await this.deps.persistence.savePushGroups()
    if (options.explicitTarget) {
      return { changed: true, message: `已从 SteamID ${steamId} 的联动推送组中移除群 ${groupId}。` }
    }
    return { changed: true, message: `本群已从 SteamID ${steamId} 的联动推送组移除。` }
  }

  /** 删除一个群：它的主监控名单与它作为分发路由的关系全部清除；不再被任何群监控的玩家清掉在线状态。 */
  async removeGroup(groupId: string): Promise<GroupMutationResult> {
    const state = this.deps.state
    const persistence = this.deps.persistence
    const hasPrimary = this.groups.has(groupId)
    const routedSids = [...state.pushGroups]
      .filter(([, targets]) => targets.some((target) => pyStr(target) === pyStr(groupId)))
      .map(([sid]) => sid)
    const removedSids = new Set<string>([...state.steamIdsOf(groupId).map(pyStr), ...routedSids.map(pyStr)])
    if (!hasPrimary && routedSids.length === 0) {
      return { changed: false, message: `群聊 ${groupId} 未绑定任何SteamID，无需清理。` }
    }

    for (const sid of state.steamIdsOf(groupId)) state.pushGroups.delete(sid)
    for (const sid of routedSids) {
      const targets = (state.pushGroups.get(sid) ?? []).filter((target) => pyStr(target) !== pyStr(groupId))
      if (targets.length) state.pushGroups.set(sid, targets)
      else state.pushGroups.delete(sid)
    }

    this.groups.delete(groupId)
    state.groupLastStates.delete(groupId)
    state.groupLastQuitTimes.delete(groupId)
    this.deps.sessions.discardGroup(groupId)
    state.groupRecentGames.delete(groupId)
    state.nextPollTime.delete(groupId)
    state.runningGroups.delete(groupId)
    state.groupMonitorEnabled.delete(groupId)
    state.groupAchievementEnabled.delete(groupId)
    state.notifyTargets.delete(groupId)
    this.deps.achievements.forget({ groupId })

    const remainingSids = new Set<string>()
    for (const ids of this.groups.values()) {
      for (const sid of ids) remainingSids.add(pyStr(sid))
    }
    for (const sid of removedSids) {
      if (remainingSids.has(sid)) continue
      state.presenceOnlineSince.delete(sid)
      state.presencePendingOffline.delete(sid)
      state.presenceSettledOfflineAt.delete(sid)
    }
    await persistence.saveGroups()
    await persistence.savePushGroups()
    await persistence.saveNotifyTargets()
    await persistence.saveSwitches()
    await persistence.savePersistentData(true)
    if (this.deps.ownedGames) await this.deps.ownedGames.pruneOrphans()
    return {
      changed: true,
      message: `已删除群聊 ${groupId} 的所有SteamID和分发路由，相关状态数据已清空。`,
    }
  }

  /** 清空所有群的所有 SteamID 与相关运行时状态。 */
  async clearAllIds(): Promise<GroupMutationResult> {
    const state = this.deps.state
    const persistence = this.deps.persistence
    this.deps.achievements.forget()
    state.groupSteamIds.clear()
    state.pushGroups.clear()
    state.runningGroups.clear()
    state.groupMonitorEnabled.clear()
    state.groupAchievementEnabled.clear()
    await persistence.saveSwitches()
    state.nextPollTime.clear()
    state.groupLastStates.clear()
    state.groupLastQuitTimes.clear()
    this.deps.sessions.load(null)
    state.groupRecentGames.clear()
    state.pendingNotifications.clear()
    state.presenceOnlineSince.clear()
    state.presencePendingOffline.clear()
    state.presenceSettledOfflineAt.clear()
    state.notifyTargets.clear()
    await persistence.saveGroups()
    await persistence.savePushGroups()
    await persistence.saveNotifyTargets()
    await persistence.savePersistentData(true)
    if (this.deps.ownedGames) await this.deps.ownedGames.clearAndFlush()
    return { changed: true, message: '已删除所有群聊的所有SteamID，相关状态数据已清空。' }
  }

  /** 某群能看到的玩家（主监控 + 分发路由）及其状态；状态优先取本群的基线，其次取主监控群的。 */
  listGroupPlayers(groupId: string): { sid: string; state: PlayerSnapshot | Record<string, never> }[] {
    const state = this.deps.state
    const pushIds = [...state.pushGroups]
      .filter(([, targets]) => targets.some((target) => pyStr(target) === pyStr(groupId)))
      .map(([sid]) => sid)
    const steamIds = [...new Set([...state.steamIdsOf(groupId).map(pyStr), ...pushIds.map(pyStr)])]
    const groupStates = state.groupLastStates.get(groupId) ?? new Map<string, PlayerSnapshot>()
    return steamIds.map((sid) => {
      const own = groupStates.get(sid)
      if (own !== undefined && pyTruthy(own)) return { sid, state: own }
      const owner = state.primaryGroupOf(sid)
      return { sid, state: (owner ? state.groupLastStates.get(owner)?.get(sid) : undefined) ?? {} }
    })
  }

  async setBinding(qq: string, steamId: string, nickname = ''): Promise<void> {
    this.bindings.set(qq, { sid: steamId, nickname })
    await this.deps.persistence.saveBindings()
  }

  async removeBinding(qq: string): Promise<boolean> {
    if (!this.bindings.has(qq)) return false
    this.bindings.delete(qq)
    await this.deps.persistence.saveBindings()
    return true
  }

  async updateBindingNickname(qq: string, nickname: string): Promise<boolean> {
    const binding = this.bindings.get(qq)
    if (!binding) return false
    this.bindings.set(qq, { ...binding, nickname })
    await this.deps.persistence.saveBindings()
    return true
  }
}
