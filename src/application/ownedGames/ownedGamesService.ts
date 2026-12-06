/**
 * Steam 游戏库同步、新入库差分与补发编排。
 *
 * 对应原插件 src/application/services/owned_games.py。独立循环、每玩家锁、补发队列、
 * 预算与限流均归实例所有；宿主数据库、时钟、通知与渲染全部由构造函数注入。
 */
import type { Clock } from '../ports/clock.js'
import { isAbortError } from '../ports/clock.js'
import type { Logger } from '../../infrastructure/logging/logger.js'
import { formatError } from '../../infrastructure/logging/redact.js'
import { OwnedGamesInvisible, OwnedGamesRateLimited, SteamClientError } from '../../infrastructure/steam/errors.js'
import type { RenderResources } from '../../infrastructure/render/resources.js'
import { shouldSkipGame } from '../../domain/monitoring/gameFilter.js'
import type { GameFilterConfig } from '../../domain/monitoring/gameFilter.js'
import { pyCasefold, pyInt, pyStr, pyTruthy } from '../../domain/pyCompat.js'
import type { OwnedGamesStore, OwnedPendingItem, OwnedPlayerState } from '../ports/ownedGamesStore.js'
import type { NotificationItem } from '../state/notificationItem.js'
import type { MonitorState } from '../state/monitorState.js'
import { KeyedMutex } from '../support/async.js'

export const PENDING_MAX_TRIES = 5
export const MIN_INTERVAL_SECONDS = 600
export const DEFAULT_INTERVAL_SECONDS = 1800
export const DEFAULT_DAILY_BUDGET = 3000
export const DEFAULT_MAX_PER_NOTIFY = 5
export const DEFAULT_GRACE_DAYS = 7
export const RECENT_HISTORY_LIMIT = 20
export const DAY_ROLLOVER_HOUR = 4
export const DEFAULT_AUTO_COMPACT_THRESHOLD = 3
export const DEFAULT_COMPACT_PAGE_SIZE = 8
export const DEFAULT_COMPACT_MAX_PAGES = 3
export const DEFAULT_COMPACT_COVER_CONCURRENCY = 4
export const BATCH_KIND = 'owned_batch'
export const NOTIFY_STYLES = ['auto', 'detailed', 'compact'] as const
export type OwnedNotifyStyle = (typeof NOTIFY_STYLES)[number]

export interface OwnedGamesSettings extends GameFilterConfig {
  enableOwnedGamesNotify?: unknown
  ownedGamesPollInterval?: unknown
  ownedGamesMaxPerNotify?: unknown
  ownedGamesIncludeFree?: unknown
  ownedGamesNotifyStyle?: unknown
  ownedGamesAutoCompactThreshold?: unknown
  ownedGamesCompactPageSize?: unknown
  ownedGamesCompactMaxPages?: unknown
  ownedGamesCompactCoverConcurrency?: unknown
  ownedGamesGraceDays?: unknown
  ownedGamesIgnoreAppids?: unknown
  ownedGamesDailyBudget?: unknown
}

export interface OwnedGamesSteam {
  fetchOwnedGames(
    steamId: string,
    includeAppinfo?: boolean,
    includePlayedFreeGames?: boolean,
    retry?: number,
    signal?: AbortSignal,
  ): Promise<{ appid: number; [key: string]: unknown }[]>
  getGameNames(gameid: unknown, fallbackName?: string | null, signal?: AbortSignal): Promise<[string, string]>
}

export interface OwnedCardBuilder {
  buildCard(game: { id: string; title: string; appid: string }, options: { includeItad: boolean; includeReviews: boolean }): Promise<{ cardData?: Record<string, unknown> | null }>
}

export interface OwnedGamesMedia {
  getAvatarPath(steamid: string, url: string | null): Promise<string | null>
  resolveAvatarFrame(steamid: string): Promise<string | null>
  getHorizontalCoverPath(gameid: string, options?: { appid?: unknown }): Promise<string | null>
  getCoverPath(gameid: string, gameName: string, options?: { appid?: unknown }): Promise<string | null>
}

export interface OwnedGameRenderInput {
  playerName: string
  gameName: string
  steamid: string
  avatarUrl: string | null
  appid: string
  cardData: Record<string, unknown> | null
  ownedCount: number
  addedAt: number
  version?: string | null
  resources: RenderResources
  media: OwnedGamesMedia
}

export interface OwnedBatchRenderInput {
  playerName: string
  items: { appid: string; name: string }[]
  steamid: string
  avatarUrl: string | null
  page: number
  pages: number
  pageSize: number
  ownedCount: number
  addedCount: number
  addedAt: number
  version?: string | null
  resources: RenderResources
  media: OwnedGamesMedia
  coverConcurrency: number
}

export interface OwnedGamesRenderers {
  resources: RenderResources
  media: OwnedGamesMedia
  renderOwned(input: OwnedGameRenderInput): Promise<Buffer>
  renderBatch(input: OwnedBatchRenderInput): Promise<Buffer>
}

export type OwnedGamesSender = (groupId: string, notifications: NotificationItem[]) => Promise<NotificationItem[]>

export interface OwnedGamesServiceDeps {
  state: MonitorState
  settings: () => OwnedGamesSettings
  clock: Clock
  logger: Logger
  steam: OwnedGamesSteam
  store: OwnedGamesStore
  sendNotification: OwnedGamesSender
  renderers?: OwnedGamesRenderers
  priceQuery?: OwnedCardBuilder | null
  version?: string | null
}

export interface OwnedSyncSummary {
  players: number
  added: number
  baselines: number
  failed: number
}

export interface OwnedPlayerOutcome {
  baseline: boolean
  added: number
  failed: boolean
}

export interface OwnedGroupReport {
  players: number
  baselines: number
  added: number
  failed: number
}

export interface OwnedListResult {
  steam_id?: string
  total_owned?: number
  synced_at?: number
  recent?: { appid: string; name: string; added_at: number }[]
  games?: { appid: unknown; name: unknown }[]
  matched?: number
  offset?: number
  next_offset?: number | null
  note?: string
  error?: string
}

const clampInt = (value: unknown, fallback: number, min: number, max: number): number => {
  const parsed = pyInt(value)
  return Math.min(max, Math.max(min, parsed || fallback))
}

/** 原 resolve_notify_style：auto 按新增数量切换 detailed / compact。 */
export function resolveNotifyStyle(style: unknown, addedCount: number | readonly unknown[], threshold: unknown): 'detailed' | 'compact' {
  const value = pyStr(style || 'auto').trim().toLowerCase()
  const normalized: OwnedNotifyStyle = (NOTIFY_STYLES as readonly string[]).includes(value) ? value as OwnedNotifyStyle : 'auto'
  if (normalized !== 'auto') return normalized
  const limit = clampInt(threshold, DEFAULT_AUTO_COMPACT_THRESHOLD, 1, Number.MAX_SAFE_INTEGER)
  const count = typeof addedCount === 'number' ? addedCount : addedCount.length
  return count >= limit ? 'compact' : 'detailed'
}

/** 原 paginate_compact_entries：至少一页，page_size 夹在 1..20。 */
export function paginateCompactEntries<T>(entries: readonly T[] | null | undefined, pageSize: unknown, maxPages?: unknown): T[][] {
  const items = [...(entries || [])]
  const size = clampInt(pageSize, DEFAULT_COMPACT_PAGE_SIZE, 1, 20)
  const chunks: T[][] = []
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size))
  if (!chunks.length) chunks.push([])
  if (maxPages !== undefined && maxPages !== null) chunks.splice(clampInt(maxPages, DEFAULT_COMPACT_MAX_PAGES, 1, 10))
  return chunks
}

export class OwnedGamesService {
  private readonly state: MonitorState
  private readonly settings: () => OwnedGamesSettings
  private readonly clock: Clock
  private readonly logger: Logger
  private readonly steam: OwnedGamesSteam
  readonly store: OwnedGamesStore
  private readonly sendNotification: OwnedGamesSender
  private readonly renderers?: OwnedGamesRenderers
  private readonly priceQuery?: OwnedCardBuilder | null
  private readonly version?: string | null
  private readonly locks = new KeyedMutex()
  private readonly enrichLock = new KeyedMutex()
  private readonly failUntil = new Map<string, number>()
  private rateLimitStreak = 0
  backoffUntil = 0
  private dayKey: string | null = null
  dayCalls = 0
  private dirty = false

  constructor(deps: OwnedGamesServiceDeps) {
    this.state = deps.state
    this.settings = deps.settings
    this.clock = deps.clock
    this.logger = deps.logger
    this.steam = deps.steam
    this.store = deps.store
    this.sendNotification = deps.sendNotification
    this.renderers = deps.renderers
    this.priceQuery = deps.priceQuery
    this.version = deps.version
  }

  get players(): Map<string, OwnedPlayerState> { return this.store.players }

  async load(): Promise<void> {
    try { await this.store.load() } catch (error) { this.logger.warn(`[游戏库] 快照加载失败，将重新建立基线: ${formatError(error)}`) }
  }

  forget(steamId: string): boolean { return this.store.forget(steamId) }
  forgetMany(steamIds: Iterable<string>): boolean {
    let changed = false
    for (const sid of steamIds || []) changed = this.store.forget(sid) || changed
    return changed
  }
  clear(): void { this.store.clear() }

  private async flushNow(): Promise<void> {
    try { await this.store.flush(); this.dirty = false } catch (error) { this.logger.error(`[游戏库] 快照落盘失败: ${formatError(error)}`) }
  }

  async forgetAndFlush(steamId: string): Promise<boolean> {
    const changed = this.store.forget(steamId)
    if (changed) await this.flushNow()
    return changed
  }

  async pruneOrphans(): Promise<string[]> {
    const stale = this.store.prune(this.knownSids())
    if (stale.length) { this.dirty = true; await this.flushNow() }
    return stale
  }

  async clearAndFlush(): Promise<void> { this.store.clear(); await this.flushNow() }

  private enabled(): boolean { return pyTruthy(this.settings().enableOwnedGamesNotify) }
  intervalSeconds(): number { return Math.max(MIN_INTERVAL_SECONDS, clampInt(this.settings().ownedGamesPollInterval, DEFAULT_INTERVAL_SECONDS, 0, Number.MAX_SAFE_INTEGER)) }
  maxPerNotify(): number { return clampInt(this.settings().ownedGamesMaxPerNotify, DEFAULT_MAX_PER_NOTIFY, 1, 20) }
  private includeFree(): boolean { return pyTruthy(this.settings().ownedGamesIncludeFree ?? true) }
  style(): OwnedNotifyStyle {
    const value = pyStr(this.settings().ownedGamesNotifyStyle || 'auto').trim().toLowerCase()
    return (NOTIFY_STYLES as readonly string[]).includes(value) ? value as OwnedNotifyStyle : 'auto'
  }
  autoThreshold(): number { return clampInt(this.settings().ownedGamesAutoCompactThreshold, DEFAULT_AUTO_COMPACT_THRESHOLD, 1, 20) }
  effectiveStyle(count: number): 'detailed' | 'compact' { return resolveNotifyStyle(this.style(), count, this.autoThreshold()) }
  compactPageSize(): number { return clampInt(this.settings().ownedGamesCompactPageSize, DEFAULT_COMPACT_PAGE_SIZE, 1, 20) }
  compactMaxPages(): number { return clampInt(this.settings().ownedGamesCompactMaxPages, DEFAULT_COMPACT_MAX_PAGES, 1, 10) }
  compactCoverConcurrency(): number { return clampInt(this.settings().ownedGamesCompactCoverConcurrency, DEFAULT_COMPACT_COVER_CONCURRENCY, 1, 8) }
  private graceSeconds(): number { return Math.max(0, pyInt(this.settings().ownedGamesGraceDays) ?? DEFAULT_GRACE_DAYS) * 86400 }
  private ignoreAppids(): Set<string> {
    return new Set(pyStr(this.settings().ownedGamesIgnoreAppids || '').split(',').map((item) => item.trim()).filter(Boolean))
  }

  /** 独立后台循环：60 秒首轮；随后 retry_pending + sync_all，按周期或退避休眠。 */
  async runLoop(signal?: AbortSignal): Promise<void> {
    this.logger.info(`[游戏库] 新入库播报服务启动：间隔 ${this.intervalSeconds()}s，播报开关 ${this.enabled() ? '开启' : '关闭'}，已加载 ${this.players.size} 位玩家快照，60 秒后执行首轮同步`)
    await this.clock.sleep(60_000, signal)
    try { await this.syncAll(false, signal) } catch (error) { if (isAbortError(error) || signal?.aborted) throw error; this.logger.error(`[游戏库] 首轮同步失败，将按周期重试: ${formatError(error)}`) }
    for (;;) {
      try {
        if (this.clock.nowSeconds() < this.backoffUntil) {
          await this.clock.sleep(Math.min(300_000, Math.max(5_000, (this.backoffUntil - this.clock.nowSeconds()) * 1000)), signal)
          continue
        }
        if (!this.budgetAvailable()) {
          this.logger.warn(`[游戏库] 今日 API 调用预算已用尽（${this.dayCalls}/${this.dailyBudget()}），暂停采集，待 ${DAY_ROLLOVER_HOUR}:00 统计日切换后自动恢复`)
          await this.clock.sleep(this.secondsToNextDay() * 1000, signal)
          continue
        }
        await this.retryPending(signal)
        await this.syncAll(false, signal)
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) throw error
        this.logger.error(`[游戏库] 本轮异常，将在下轮继续: ${formatError(error)}`)
      } finally {
        if (this.dirty) await this.flushNow()
      }
      await this.clock.sleep(this.intervalSeconds() * 1000, signal)
    }
  }

  private routing(): Map<string, string[]> {
    const routing = new Map<string, string[]>()
    for (const [rawGroupId, ids] of this.state.groupSteamIds) {
      const groupId = pyStr(rawGroupId)
      if (!this.state.runningGroups.has(groupId) || !this.state.isMonitorEnabled(groupId)) continue
      for (const rawSid of ids || []) {
        const sid = pyStr(rawSid)
        const targets = routing.get(sid) ?? []
        if (!targets.includes(groupId)) targets.push(groupId)
        routing.set(sid, targets)
      }
    }
    return routing
  }

  private knownSids(): Set<string> {
    const sids = new Set<string>()
    for (const ids of this.state.groupSteamIds.values()) for (const sid of ids || []) sids.add(pyStr(sid))
    return sids
  }

  async syncAll(baselineOnly = false, signal?: AbortSignal): Promise<OwnedSyncSummary> {
    const routing = this.routing()
    const stale = this.store.prune(this.knownSids())
    if (stale.length) { this.dirty = true; this.logger.info(`[游戏库] 已清理 ${stale.length} 个不在监控名单中的玩家快照`) }
    const sids = [...routing.keys()].filter((sid) => this.isSidReady(sid))
    const summary: OwnedSyncSummary = { players: sids.length, added: 0, baselines: 0, failed: 0 }
    if (!sids.length) { this.logger.info('[游戏库] 本轮同步：当前没有处于监控中的玩家，跳过'); return summary }
    // 与原 asyncio.gather(return_exceptions=True) 一致：单个玩家失败不影响其它玩家。
    const results = await Promise.all(sids.map(async (sid): Promise<OwnedPlayerOutcome | null> => {
      try { return await this.syncPlayer(sid, routing.get(sid)!, baselineOnly, signal) }
      catch (error) { if (isAbortError(error) || signal?.aborted) throw error; this.logger.error(`[游戏库] 玩家同步异常 (sid=${sid}): ${formatError(error)}`); return null }
    }))
    for (const result of results) {
      if (!result) { summary.failed += 1; continue }
      summary.added += result.added
      if (result.baseline) summary.baselines += 1
      if (result.failed) summary.failed += 1
    }
    if (summary.added || summary.failed || summary.baselines) this.logger.info(`[游戏库] 本轮同步：玩家 ${summary.players}，新入库 ${summary.added}，新建基线 ${summary.baselines}，失败 ${summary.failed}`)
    else this.logger.info(`[游戏库] 本轮同步完成：${summary.players} 位玩家，无新增播报`)
    return summary
  }

  syncPlayer(steamId: string, groups: readonly string[], baselineOnly = false, signal?: AbortSignal): Promise<OwnedPlayerOutcome> {
    const sid = pyStr(steamId)
    return this.locks.run(sid, () => this.syncPlayerLocked(sid, groups.map(pyStr), baselineOnly, signal))
  }

  private async syncPlayerLocked(sid: string, groups: string[], baselineOnly: boolean, signal?: AbortSignal): Promise<OwnedPlayerOutcome> {
    let games: { appid: number; [key: string]: unknown }[]
    try {
      games = await this.steam.fetchOwnedGames(sid, false, this.includeFree(), undefined, signal)
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error
      this.markFail(sid)
      if (error instanceof OwnedGamesRateLimited) this.onRateLimited()
      else if (error instanceof OwnedGamesInvisible) this.logger.info(`[游戏库] ${sid} 游戏详情不可见，本轮跳过且不影响已有基线: ${error}`)
      else if (error instanceof SteamClientError) this.logger.warn(`[游戏库] ${sid} 读取失败，本轮跳过: ${error}`)
      else throw error
      return { baseline: false, added: 0, failed: true }
    }
    this.countCall()
    this.rateLimitStreak = 0
    const now = this.clock.nowSeconds()
    const state = this.players.get(sid) ?? this.createState(sid)
    state.failCount = 0
    state.lastOkAt = now
    this.failUntil.delete(sid)
    const currentIds = [...new Set(games.filter((game) => game && Number.isInteger(game.appid)).map((game) => game.appid))].sort((a, b) => a - b)
    if (!state.baselineAt) {
      state.ids = currentIds
      state.baselineAt = now
      this.dirty = true
      this.logger.info(`[游戏库] ${sid} 首轮基线已建立：${currentIds.length} 款（不播报）`)
      return { baseline: true, added: 0, failed: false }
    }
    const previous = new Set(state.ids)
    const current = new Set(currentIds)
    const addedIds = [...current].filter((appid) => !previous.has(appid)).sort((a, b) => a - b)
    const removedIds = [...previous].filter((appid) => !current.has(appid))
    const graceSeconds = this.graceSeconds()
    const effective = this.filterNewAppids(addedIds, state.grace, now, graceSeconds)
    for (const appid of removedIds) state.grace.set(pyStr(appid), now)
    this.pruneGrace(state.grace, now, graceSeconds)
    state.ids = currentIds
    this.dirty = true
    if (effective.length) this.recordRecent(state, effective, now)
    if (removedIds.length) this.logger.info(`[游戏库] ${sid} 检出 ${removedIds.length} 款移出游戏库（退款/移除等，不播报）`)
    if (baselineOnly || !effective.length) return { baseline: false, added: 0, failed: false }
    const announced = await this.announce(sid, groups, effective, state, signal)
    return { baseline: false, added: announced, failed: false }
  }

  private createState(sid: string): OwnedPlayerState {
    const state: OwnedPlayerState = { ids: [], baselineAt: 0, lastOkAt: 0, failCount: 0, grace: new Map(), pending: [], recent: [] }
    this.players.set(sid, state)
    return state
  }

  filterNewAppids(addedIds: readonly number[], grace: Map<string, number>, now: number, graceSeconds: number): number[] {
    const effective: number[] = []
    const ignored = this.ignoreAppids()
    for (const appid of addedIds) {
      const key = pyStr(appid)
      const stamp = grace.get(key)
      if (stamp !== undefined && now - stamp <= graceSeconds) continue
      if (ignored.has(key)) continue
      if (shouldSkipGame(this.settings(), appid)) continue
      effective.push(appid)
    }
    return effective
  }

  pruneGrace(grace: Map<string, number>, now: number, graceSeconds: number): void {
    const keep = Math.max(graceSeconds * 2, 14 * 86400)
    for (const [key, value] of grace) if (now - value > keep) grace.delete(key)
  }

  recordRecent(state: OwnedPlayerState, appids: readonly number[], now: number): void {
    for (const appid of appids) state.recent.push({ appid: pyStr(appid), name: `AppID ${appid}`, addedAt: now })
    state.recent.splice(0, Math.max(0, state.recent.length - RECENT_HISTORY_LIMIT))
  }

  private async announce(sid: string, groups: string[], appids: number[], state: OwnedPlayerState, signal?: AbortSignal): Promise<number> {
    if (!this.enabled()) { this.logger.info(`[游戏库] ${sid} 检出 ${appids.length} 款新增，但播报开关已关闭，仅更新本地快照`); return 0 }
    return this.effectiveStyle(appids.length) === 'compact'
      ? this.announceCompact(sid, groups, appids, state, signal)
      : this.announceDetailed(sid, groups, appids, state, signal)
  }

  private async gameName(appid: number, signal?: AbortSignal): Promise<string> {
    try { const [name] = await this.steam.getGameNames(appid, undefined, signal); return pyStr(name || `AppID ${appid}`) }
    catch (error) { if (isAbortError(error) || signal?.aborted) throw error; this.logger.warn(`[游戏库] 获取游戏名失败（appid=${appid}）: ${formatError(error)}`); return `AppID ${appid}` }
  }

  private updateRecentNames(state: OwnedPlayerState, appid: string, name: string): void {
    for (const entry of state.recent) if (entry.appid === appid) entry.name = name
  }

  private async deliverNewItems(sid: string, state: OwnedPlayerState, items: OwnedPendingItem[], signal?: AbortSignal): Promise<void> {
    state.pending.push(...items)
    this.dirty = true
    for (const item of items) {
      try { await this.flushItemOnce(sid, state, item, signal) }
      catch (error) {
        if (isAbortError(error) || signal?.aborted) throw error
        this.logger.error(`[游戏库] 首次播报异常（sid=${sid}, appid=${item.appid ?? item.page}）: ${formatError(error)}`)
      }
    }
    state.pending = state.pending.filter((item) => item.groups.length || item.deliveries.length)
  }

  private async announceDetailed(sid: string, groups: string[], appids: number[], state: OwnedPlayerState, signal?: AbortSignal): Promise<number> {
    const now = this.clock.nowSeconds()
    const items: OwnedPendingItem[] = []
    for (const [index, appid] of appids.entries()) {
      const render = index < this.maxPerNotify()
      const cardData = render ? await this.enrichCard(appid, signal) : null
      const name = cardData?.name ? pyStr(cardData.name) : await this.gameName(appid, signal)
      this.logger.info(`[游戏库] ${sid} 检出新增：${name}（appid=${appid}）`)
      items.push({ appid: pyStr(appid), name, addedAt: now, tries: 0, render, groups: [...groups], deliveries: [], cardData: cardData ?? undefined })
      this.updateRecentNames(state, pyStr(appid), name)
    }
    await this.deliverNewItems(sid, state, items, signal)
    return items.length
  }

  private async announceCompact(sid: string, groups: string[], appids: number[], state: OwnedPlayerState, signal?: AbortSignal): Promise<number> {
    const now = this.clock.nowSeconds()
    const entries: { appid: string; name: string }[] = []
    for (const appid of appids) {
      const name = await this.gameName(appid, signal)
      this.logger.info(`[游戏库] ${sid} 检出新增：${name}（appid=${appid}）`)
      entries.push({ appid: pyStr(appid), name })
      this.updateRecentNames(state, pyStr(appid), name)
    }
    const pageSize = this.compactPageSize()
    const chunks = paginateCompactEntries(entries, pageSize, this.compactMaxPages())
    const pages = Math.max(1, Math.ceil(entries.length / pageSize))
    const shown = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
    const items: OwnedPendingItem[] = chunks.map((chunk, index) => ({
      kind: BATCH_KIND, addedAt: now, tries: 0, render: true, page: index + 1, pages,
      addedCount: entries.length, shownCount: shown, pageSize, groups: [...groups], deliveries: [], items: chunk,
    }))
    await this.deliverNewItems(sid, state, items, signal)
    this.logger.info(`[游戏库] ${sid} 简洁模式播报：新增 ${entries.length} 款，共 ${pages} 页`)
    return entries.length
  }

  private async enrichCard(appid: number, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
    if (!this.priceQuery) return null
    return this.enrichLock.run('enrich', async () => {
      try { return (await this.priceQuery!.buildCard({ id: '', title: '', appid: pyStr(appid) }, { includeItad: false, includeReviews: true })).cardData || null }
      catch (error) { if (isAbortError(error) || signal?.aborted) throw error; this.logger.warn(`[游戏库] 商店详情/评价获取失败（appid=${appid}），卡片将降级: ${formatError(error)}`); return null }
    })
  }

  private buildItemNotification(sid: string, item: OwnedPendingItem, state: OwnedPlayerState): NotificationItem {
    const status = this.state.groupLastStates.get(item.groups[0] ?? '')?.get(sid) ?? {}
    const name = this.state.displayNameOf(sid, status.name || sid)
    const avatarUrl = status.avatarfull || status.avatar || null
    const common = { sid, name, avatarUrl, addedAt: item.addedAt, ownedCount: state.ids.length, render: item.render }
    if (item.kind === BATCH_KIND) return {
      ...common, type: BATCH_KIND, page: Math.max(1, item.page ?? 1), pages: Math.max(1, item.pages ?? 1),
      addedCount: Math.max(0, item.addedCount ?? 0), shownCount: Math.max(0, item.shownCount ?? 0),
      pageSize: Math.max(0, item.pageSize ?? 0), items: item.items ?? [],
    }
    return { ...common, type: 'owned', gameid: pyStr(item.appid), game: item.name || `AppID ${item.appid}`, cardData: item.cardData ?? null }
  }

  private async flushItemOnce(sid: string, state: OwnedPlayerState, item: OwnedPendingItem, signal?: AbortSignal): Promise<void> {
    const groups = item.groups.map(pyStr)
    if (!groups.length) return
    const label = item.kind === BATCH_KIND ? `第 ${item.page}/${item.pages} 页` : item.name || `AppID ${item.appid}`
    // 每群单独读状态并构造通知，避免上一群的目标 / 状态污染下一群。
    const originalGroups = [...item.groups]
    let completed = 0
    try {
      for (const groupId of groups) {
        const groupItem = { ...item, groups: [groupId] }
        const noti = this.buildItemNotification(sid, groupItem, state)
        const failed = await this.sendToGroup(groupId, noti, signal)
        if (failed.length) {
          this.logger.warn(`[游戏库] 播报发送失败：${label} → 群 ${groupId}，已进入补发队列`)
          for (const failedNoti of failed) item.deliveries.push({ groupId, noti: structuredClone(failedNoti) })
        } else this.logger.info(`[游戏库] 播报已送达：${label} → 群 ${groupId}`)
        completed++
      }
    } finally {
      // 中止时保留当前及后续群；已完成群不重复补发。
      item.groups = originalGroups.slice(completed)
      this.dirty = true
    }
  }

  private async sendToGroup(groupId: string, noti: NotificationItem, signal?: AbortSignal): Promise<NotificationItem[]> {
    try {
      const failed = await this.sendNotification(pyStr(groupId), [{ ...noti }])
      return failed.map((item) => ({ ...item }))
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error
      this.logger.error(`[游戏库] 播报发送异常 (group_id=${groupId}): ${formatError(error)}`)
      return [{ ...noti }]
    }
  }

  async retryPending(signal?: AbortSignal): Promise<number> {
    if (!this.enabled()) return 0
    let delivered = 0
    for (const [sid, state] of [...this.players]) {
      if (!state.pending.length) continue
      await this.locks.run(sid, async () => {
        const remaining: OwnedPendingItem[] = []
        for (const item of state.pending) {
          let stillPending: boolean
          try { stillPending = await this.retryItem(sid, state, item, signal) }
          catch (error) {
            if (isAbortError(error) || signal?.aborted) throw error
            this.logger.error(`[游戏库] 补发播报异常 (sid=${sid}): ${formatError(error)}`)
            stillPending = true
          }
          if (!stillPending) { delivered += 1; continue }
          item.tries += 1
          if (item.tries > PENDING_MAX_TRIES) {
            this.logger.warn(`[游戏库] ${sid} 的新入库播报（appid=${item.appid}）连续失败 ${item.tries} 次，放弃补发`)
            continue
          }
          remaining.push(item)
        }
        state.pending = remaining
        this.dirty = true
      }, )
    }
    if (delivered) this.logger.info(`[游戏库] 已补发 ${delivered} 条未送达的新入库播报`)
    return delivered
  }

  private async retryItem(sid: string, state: OwnedPlayerState, item: OwnedPendingItem, signal?: AbortSignal): Promise<boolean> {
    if (item.groups.length) {
      await this.flushItemOnce(sid, state, item, signal)
      return Boolean(item.groups.length || item.deliveries.length)
    }
    const deliveries: OwnedPendingItem['deliveries'] = []
    for (const delivery of item.deliveries) {
      const failed = await this.sendToGroup(delivery.groupId, delivery.noti as NotificationItem, signal)
      for (const noti of failed) deliveries.push({ groupId: pyStr(delivery.groupId || ''), noti: structuredClone(noti) })
    }
    item.deliveries = deliveries
    return deliveries.length > 0
  }

  async syncGroupWithReport(groupId: string, announce = false, signal?: AbortSignal): Promise<OwnedGroupReport> {
    const gid = pyStr(groupId)
    const sids = [...new Set(this.state.groupSteamIds.get(gid)?.map(pyStr) ?? [])]
    const result: OwnedGroupReport = { players: sids.length, baselines: 0, added: 0, failed: 0 }
    for (const sid of sids) {
      try {
        const outcome = await this.syncPlayer(sid, [gid], !announce, signal)
        if (outcome.failed) result.failed += 1
        else { if (outcome.baseline) result.baselines += 1; result.added += outcome.added }
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) throw error
        this.logger.error(`[游戏库] 手动同步异常 (sid=${sid}): ${formatError(error)}`)
        result.failed += 1
      }
    }
    await this.flushNow()
    this.logger.info(`[游戏库] 手动同步（群 ${gid}）：玩家 ${result.players}，新入库 ${result.added}，新建基线 ${result.baselines}，失败 ${result.failed}`)
    return result
  }

  /** 只接受发送者本人的绑定；返回字段保持 Python / LLM 工具的 snake_case。 */
  async listForSender(senderId: string, query = '', offset = 0, limit = 20, signal?: AbortSignal): Promise<OwnedListResult> {
    const binding = this.state.bindings.get(pyStr(senderId))
    const sid = binding?.sid ? pyStr(binding.sid) : null
    if (!sid) return { error: '当前用户尚未绑定 Steam 账号；请在群内使用 /steam addid SteamID @用户 绑定。' }
    const state = this.players.get(sid)
    const cachedTotal = state ? state.ids.length : null
    const syncedAt = state ? state.lastOkAt : 0
    const queryText = pyStr(query || '').trim()
    if (!queryText && cachedTotal !== null) return {
      steam_id: sid, total_owned: cachedTotal, synced_at: syncedAt,
      recent: state!.recent.slice(-RECENT_HISTORY_LIMIT).reverse().map((entry) => ({ appid: entry.appid, name: entry.name, added_at: entry.addedAt })),
      games: [], note: '如需按名称检索具体游戏，请附带关键词。',
    }
    let games: { appid: number; [key: string]: unknown }[]
    try { games = await this.steam.fetchOwnedGames(sid, true, true, undefined, signal) }
    catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error
      if (error instanceof SteamClientError) {
        if (cachedTotal === null) return { error: `无法读取 Steam 游戏库：${error}` }
        return { steam_id: sid, total_owned: cachedTotal, synced_at: syncedAt, games: [], error: '实时读取失败，仅返回缓存统计。' }
      }
      throw error
    }
    this.countCall()
    const needle = pyCasefold(queryText)
    const matched = games.filter((game) => pyCasefold(pyStr(game.name || '')).includes(needle))
    const start = Math.max(0, pyInt(offset) ?? 0)
    const pageSize = clampInt(limit, 20, 1, 50)
    const page = matched.slice(start, start + pageSize)
    return {
      steam_id: sid, total_owned: games.length, matched: matched.length, offset: start,
      next_offset: start + page.length < matched.length ? start + page.length : null,
      games: page.map((game) => ({ appid: game.appid, name: game.name || `AppID ${game.appid}` })),
    }
  }

  markFail(steamId: string): void {
    const sid = pyStr(steamId)
    const state = this.players.get(sid) ?? this.createState(sid)
    state.failCount += 1
    const cooldown = Math.min(21600, 300 * 2 ** Math.min(state.failCount - 1, 6))
    this.failUntil.set(sid, this.clock.nowSeconds() + cooldown)
    this.dirty = true
    if (state.failCount >= 2) this.logger.warn(`[游戏库] ${sid} 连续失败 ${state.failCount} 次，该玩家暂停同步 ${Math.max(1, Math.trunc(cooldown / 60))} 分钟`)
  }

  isSidReady(steamId: string): boolean { return this.clock.nowSeconds() >= (this.failUntil.get(pyStr(steamId)) ?? 0) }

  onRateLimited(): void {
    this.rateLimitStreak += 1
    const delay = Math.min(3600, 60 * 2 ** Math.min(this.rateLimitStreak, 6))
    this.backoffUntil = this.clock.nowSeconds() + delay
    this.logger.warn(`[游戏库] Steam 接口限流（429），全局退避 ${delay}s`)
  }

  dailyBudget(): number { return Math.max(50, pyInt(this.settings().ownedGamesDailyBudget) || DEFAULT_DAILY_BUDGET) }

  private currentDayKey(): string {
    const now = this.clock.nowDate()
    if (now.getHours() < DAY_ROLLOVER_HOUR) now.setDate(now.getDate() - 1)
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  }

  budgetAvailable(): boolean {
    const key = this.currentDayKey()
    if (key !== this.dayKey) { this.dayKey = key; this.dayCalls = 0 }
    return this.dayCalls < this.dailyBudget()
  }

  countCall(): void { this.dayCalls += 1 }

  secondsToNextDay(): number {
    const now = this.clock.nowDate()
    const target = new Date(now)
    target.setHours(DAY_ROLLOVER_HOUR, 0, 0, 0)
    if (now >= target) target.setDate(target.getDate() + 1)
    return Math.max(60, Math.trunc((target.getTime() - now.getTime()) / 1000) + 60)
  }

  /** 由宿主接上既有 owned-game / owned-games-batch 渲染器；失败交给通知管线按空图处理。 */
  async renderNotification(item: NotificationItem): Promise<Buffer | null> {
    if (!this.renderers) return null
    try {
      if (item.type === BATCH_KIND) return await this.renderers.renderBatch({
        playerName: pyStr(item.name || 'Steam 玩家'), items: (item.items as { appid: string; name: string }[]) ?? [],
        steamid: item.sid, avatarUrl: (item.avatarUrl as string | null) ?? null,
        page: Number(item.page ?? 1), pages: Number(item.pages ?? 1), pageSize: Number(item.pageSize ?? 0),
        ownedCount: Number(item.ownedCount ?? 0), addedCount: Number(item.addedCount ?? 0), addedAt: Number(item.addedAt ?? 0),
        resources: this.renderers.resources, media: this.renderers.media, coverConcurrency: this.compactCoverConcurrency(), version: this.version,
      })
      if (item.type === 'owned') return await this.renderers.renderOwned({
        playerName: pyStr(item.name || 'Steam 玩家'), gameName: pyStr(item.game || '未知游戏'), steamid: item.sid,
        avatarUrl: (item.avatarUrl as string | null) ?? null, appid: pyStr(item.gameid),
        cardData: (item.cardData as Record<string, unknown> | null) ?? null, ownedCount: Number(item.ownedCount ?? 0),
        addedAt: Number(item.addedAt ?? 0), resources: this.renderers.resources, media: this.renderers.media, version: this.version,
      })
      return null
    } catch (error) {
      this.logger.warn(`[游戏库] 通知图片渲染失败: ${formatError(error)}`)
      return null
    }
  }
}
