/**
 * 排行展示服务：补昵称 / 头像 / 主玩游戏，渲染图片与每日推送。
 * 对应原插件 src/application/services/rank_view.py；记账仍在 RankingService。
 */
import { pyStr, pyTruthy } from '../../domain/pyCompat.js'
import { isValidGroupId } from '../../domain/notifyTarget.js'
import type { PlayerSnapshot } from '../../domain/types.js'
import type { Clock } from '../ports/clock.js'
import type { Logger } from '../../infrastructure/logging/logger.js'
import type { RankingService, RankRow } from '../ranking/rankingService.js'
import type { MonitorState } from '../state/monitorState.js'
import type { PersistenceCoordinator } from '../persistence/persistenceCoordinator.js'
import { buildRankPushScopes } from '../../domain/ranking/pushScopes.js'
import { loadOptionalImage, renderRankImage, type RankPlayerInput } from '../../infrastructure/render/rank.js'
import type { RenderResources } from '../../infrastructure/render/resources.js'
import { image, text } from '../ports/messenger.js'
import type { Messenger } from '../ports/messenger.js'

export interface RankPushConfigResult {
  message: string
  shouldPush: boolean
}

export function parseRankPeriod(period = ''): { days: number; label: string } {
  const raw = pyStr(period ?? '').trim().toLowerCase()
  if (raw === 'week') return { days: 7, label: '最近7天' }
  if (raw === 'month') return { days: 30, label: '最近30天' }
  if (/^\d+$/.test(raw)) {
    const days = Math.max(1, Number(raw) || 1)
    return { days, label: `最近${days}天` }
  }
  return { days: 1, label: '今日' }
}

export function lookupTopGameId(
  playRecords: ReadonlyMap<string, ReadonlyMap<string, ReadonlyMap<string, { name: string }>>>,
  ranking: Pick<RankingService, 'dayKey'>,
  sid: string,
  topName: string,
  days: number,
  baseDayOffset: number,
): string | null {
  for (let index = 0; index < days; index++) {
    const day = playRecords.get(ranking.dayKey(baseDayOffset - index))
    const games = day?.get(sid)
    if (!games) continue
    for (const [gameId, info] of games) if (info.name === topName) return gameId
  }
  return null
}

export interface RankViewDeps {
  state: MonitorState
  ranking: RankingService
  clock: Clock
  logger: Logger
  persistence: Pick<PersistenceCoordinator, 'saveRankPush'>
  steam: {
    fetchPlayerStatusesBatch(steamIds: readonly string[]): Promise<Map<string, PlayerSnapshot>>
    getChineseGameName(gameid: unknown, fallbackName?: string | null): Promise<string>
  }
  displayName(steamId: string, fallback: string): string
  resources: RenderResources
  messenger: Messenger
  media: {
    getAvatarPath(steamid: string, avatarUrl: string | null): Promise<string | null>
    resolveAvatarFrame(steamid: string): Promise<string | null>
    getCoverPath(gameid: string, gameName: string): Promise<string | null>
  }
}

export class RankViewService {
  private readonly deps: RankViewDeps

  constructor(deps: RankViewDeps) {
    this.deps = deps
  }

  async enrich(rankData: RankRow[], options: { days: number; baseDayOffset?: number }): Promise<RankRow[]> {
    const { ranking, steam, state } = this.deps
    const sidSet = new Set(rankData.map((player) => player.sid))
    const statusMap = sidSet.size ? await steam.fetchPlayerStatusesBatch([...sidSet]) : new Map<string, PlayerSnapshot>()
    for (const player of rankData) {
      const info = statusMap.get(player.sid)
      const fallback = pyTruthy(info?.name) ? pyStr(info!.name) : player.sid.slice(-8)
      player.name = this.deps.displayName(player.sid, fallback)
      ;(player as RankRow & { avatarUrl: string | null }).avatarUrl = info?.avatarfull || info?.avatar || null
      ;(player as RankRow & { topGameId: string | null }).topGameId = null
      if (!player.games.length) continue
      ;(player as RankRow & { topGameId: string | null }).topGameId = lookupTopGameId(
        ranking.playRecordsView,
        ranking,
        player.sid,
        player.games[0]!.name,
        options.days,
        options.baseDayOffset ?? 0,
      )
      for (const game of player.games) {
        if (!game.gameid) continue
        const resolved = await steam.getChineseGameName(game.gameid, game.name)
        if (resolved) game.name = resolved
      }
    }
    void state
    return rankData
  }

  async collectFrames(rankData: readonly { sid: string }[]): Promise<Map<string, Awaited<ReturnType<RankViewDeps['media']['resolveAvatarFrame']>>>> {
    const frames = new Map<string, string>()
    for (const player of rankData) {
      if (!player.sid) continue
      const path = await this.deps.media.resolveAvatarFrame(player.sid)
      if (path) frames.set(player.sid, path)
    }
    return frames
  }

  async render(rankData: readonly RankRow[], periodLabel: string): Promise<Buffer> {
    const players: RankPlayerInput[] = []
    for (const row of rankData) {
      const extended = row as RankRow & { avatarUrl?: string | null; topGameId?: string | null }
      const avatarUrl = extended.avatarUrl ?? null
      const [avatarPath, framePath, coverPath] = await Promise.all([
        this.deps.media.getAvatarPath(row.sid, avatarUrl).catch(() => null),
        this.deps.media.resolveAvatarFrame(row.sid).catch(() => null),
        extended.topGameId ? this.deps.media.getCoverPath(extended.topGameId, row.games[0]?.name ?? '').catch(() => null) : Promise.resolve(null),
      ])
      const [avatar, avatarFrame, cover] = await Promise.all([
        loadOptionalImage(avatarPath),
        loadOptionalImage(framePath),
        loadOptionalImage(coverPath),
      ])
      players.push({
        sid: row.sid,
        name: row.name,
        totalMinutes: row.totalMinutes,
        avatarUrl,
        avatar,
        avatarFrame,
        topGameId: extended.topGameId ?? null,
        cover,
        games: row.games,
      })
    }
    return renderRankImage({ rankData: players, periodLabel, resources: this.deps.resources, now: this.deps.clock.nowDate() })
  }

  async renderAggregated(options: { days: number; periodLabel: string; groupId?: string | null; baseDayOffset?: number }): Promise<Buffer | null> {
    const rankData = this.deps.ranking.aggregate(options.days, this.deps.ranking.targetSids(this.deps.state.groupSteamIds, this.deps.state.pushGroups, options.groupId), options.baseDayOffset ?? 0)
    if (!rankData.length) return null
    await this.enrich(rankData, { days: options.days, baseDayOffset: options.baseDayOffset })
    return this.render(rankData, options.periodLabel)
  }

  async configurePush(param: string, groupId?: string | null): Promise<RankPushConfigResult> {
    const state = this.deps.state
    const raw = pyStr(param ?? '').trim()
    const action = raw.split(/\s+/)[0]?.toLowerCase() ?? ''
    const groups = [...state.rankPushGroups]
    if (action === 'list') {
      if (groups.length) {
        const mode = state.rankPushAll ? '全局' : '分群'
        return { message: `当前排行榜推送模式：${mode}排行，推送群：${groups.join(', ')}`, shouldPush: false }
      }
      return { message: '当前未开启任何排行榜推送。使用 /steam rank_on 或 /steam rank_on all 开启。', shouldPush: false }
    }
    if (action === 'test') return { message: '正在生成昨日排行榜，稍等...', shouldPush: true }
    if (action.startsWith('del')) {
      const parts = raw.split(/\s+/)
      const target = parts[1] ?? groupId ?? 'default'
      if (state.rankPushGroups.includes(target)) {
        state.rankPushGroups = state.rankPushGroups.filter((group) => group !== target)
        await this.deps.persistence.saveRankPush()
        return { message: `已关闭群 ${target} 的每日排行榜推送。`, shouldPush: false }
      }
      return { message: `群 ${target} 未在推送列表中。`, shouldPush: false }
    }
    if (!groupId || !isValidGroupId(groupId)) return { message: '请在群聊中开启排行榜推送。', shouldPush: false }
    state.rankPushAll = action === 'all'
    if (!state.rankPushGroups.includes(groupId)) state.rankPushGroups.push(groupId)
    await this.deps.persistence.saveRankPush()
    return {
      message: state.rankPushAll ? '已开启每日排行榜自动推送（全局排行）' : '已开启本群每日排行榜自动推送。',
      shouldPush: false,
    }
  }

  async pushDaily(): Promise<void> {
    const scopes = buildRankPushScopes(this.deps.state.rankPushGroups, this.deps.state.rankPushAll)
    if (!scopes.length) {
      this.deps.logger.warn('[排行榜] 没有目标群可推送（请先使用 /steam rank_on 或 /steam rank_on all 开启推送）')
      return
    }
    const rendered = new Map<string, Buffer | null>()
    for (const scope of scopes) {
      const targetGroupId = scope.target
      const dataGroupId = scope.data
      const key = dataGroupId === null ? 'global' : `group:${dataGroupId}`
      if (!rendered.has(key)) {
        try {
          const data = await this.renderAggregated({ days: 1, periodLabel: '昨日', groupId: dataGroupId, baseDayOffset: -1 })
          rendered.set(key, data)
          if (!data) this.deps.logger.info(`[排行榜] ${dataGroupId === null ? '全部群' : `群 ${dataGroupId}`}昨日无游玩记录，跳过推送`)
        } catch (error) {
          this.deps.logger.error(`[排行榜] 渲染群 ${dataGroupId || '全局'} 昨日榜单失败: ${error}`)
          rendered.set(key, null)
        }
      }
      const data = rendered.get(key)
      if (!data) continue
      const target = this.deps.state.notifyTargets.get(targetGroupId)
      if (!target || !isValidGroupId(target.channelId)) {
        this.deps.logger.warn(`[排行榜] 群 ${targetGroupId} 未找到有效推送会话，跳过`)
        continue
      }
      try {
        await this.deps.messenger.send(target, [text('📊 昨日游戏时长排行榜来啦！\n'), image(data)])
        this.deps.logger.info(`[排行榜] 已推送昨日排行榜到群 ${targetGroupId}`)
      } catch (error) {
        this.deps.logger.error(`[排行榜] 推送群 ${targetGroupId} 失败: ${error}`)
      }
    }
  }
}
