/**
 * list / alllist / who 共用的玩家状态读模型：名单、主群、行拼装与文本输出。
 * 对应原插件 src/application/services/player_status_view.py；不出图、不改运行时状态。
 */
import type { Clock } from '../ports/clock.js'
import { pyFixed, pyInt, pyStr, pyTruthy } from '../../domain/pyCompat.js'
import { isEmptyGameId } from '../../domain/types.js'
import type { PlayerSnapshot } from '../../domain/types.js'
import type { MonitorState } from '../state/monitorState.js'
import type { SessionService } from '../monitoring/sessionService.js'

const PERSONA_STATUS: Readonly<Record<number, string>> = { 0: 'offline', 1: 'online', 2: 'busy', 3: 'away', 4: 'snooze' }
export const STATUS_SORT_RANK: Readonly<Record<string, number>> = {
  playing: 0, online: 1, busy: 2, away: 3, snooze: 4, offline: 5, error: 6,
}
const STATUS_ICON: Readonly<Record<string, string>> = {
  playing: '🎮', online: '🔵', offline: '💤', busy: '🔴', away: '🟣', snooze: '🟣', error: '⚠️',
}

export interface PlayerRow {
  sid: string
  name: string
  status: string
  avatarUrl: string
  game: string
  gameid: string
  playStr: string
  lastlogoff: unknown
  groupId?: string
  pollStr?: string
  [key: string]: unknown
}

export interface BuildPlayerRowInput {
  sid: string
  status?: PlayerSnapshot | null
  name?: string | null
  zhGameName?: string
  startTime?: number | null
  now?: number
  extra?: Record<string, unknown>
}

/** 把 Steam 摘要转成列表卡行。 */
export function buildPlayerRow(input: BuildPlayerRowInput): PlayerRow {
  const now = Math.trunc(input.now ?? 0)
  const sid = input.sid
  const name = input.name || sid
  const extra = input.extra ?? {}
  if (!input.status) {
    return { sid, name, status: 'error', avatarUrl: '', game: '', gameid: '', playStr: '获取失败', lastlogoff: null, ...extra }
  }
  const status = input.status
  const gameid = status.gameid ?? null
  const lastlogoff = status.lastlogoff ?? null
  const personastate = status.personastate ?? 0
  const avatarUrl = pyStr(status.avatarfull || status.avatar || '')
  if (!isEmptyGameId(gameid)) {
    const playMinutes = input.startTime ? (now - input.startTime) / 60 : 0
    const playStr = playMinutes >= 60 ? `${pyFixed(playMinutes / 60, 1)}小时` : `${pyFixed(playMinutes, 1)}分钟`
    return { sid, name, status: 'playing', avatarUrl, game: input.zhGameName ?? '', gameid: pyStr(gameid), playStr, lastlogoff, ...extra }
  }
  const persona = pyInt(pyTruthy(personastate) ? personastate : 0) ?? 0
  if (persona > 0) {
    return { sid, name, status: PERSONA_STATUS[persona] ?? 'online', avatarUrl, game: '', gameid: '', playStr: '', lastlogoff, ...extra }
  }
  const hoursAgo = lastlogoff ? (now - Number(lastlogoff)) / 3600 : 0
  return {
    sid,
    name,
    status: 'offline',
    avatarUrl,
    game: '',
    gameid: '',
    playStr: lastlogoff ? `上次在线 ${pyFixed(hoursAgo, 1)} 小时前` : '',
    lastlogoff,
    ...extra,
  }
}

export function sortRowsForImage(rows: readonly PlayerRow[]): PlayerRow[] {
  return [...rows].sort((a, b) => (STATUS_SORT_RANK[a.status] ?? 9) - (STATUS_SORT_RANK[b.status] ?? 9))
}

export function getStatusText(status: string): string {
  return ({ playing: '正在游戏', online: '在线', away: '离开', snooze: '打盹', busy: '忙碌', offline: '离线' } as Record<string, string>)[status] ?? '异常'
}

export function formatAlllistText(userList: readonly PlayerRow[]): string {
  const lines = ['=== Steam 全群玩家状态 ===\n']
  const byGroup = new Map<string, PlayerRow[]>()
  for (const user of userList) {
    const gid = pyStr(user.groupId ?? '?')
    const group = byGroup.get(gid) ?? []
    group.push(user)
    byGroup.set(gid, group)
  }
  for (const [gid, members] of byGroup) {
    lines.push(`📋 群: ${gid}`)
    for (const user of members) {
      const icon = STATUS_ICON[user.status] ?? '❓'
      const statusText = getStatusText(user.status)
      const detail = user.status === 'playing' && user.game ? ` 正在玩：${user.game}` : ''
      const play = user.playStr ? ` | 时长：${user.playStr}` : ''
      const offlineInfo = user.status === 'offline' && user.playStr ? ` | ${user.playStr}` : ''
      const poll = user.pollStr ? ` | ${user.pollStr}` : ''
      lines.push(`  ${icon} ${user.name} ${statusText}${detail}${play}${offlineInfo}`)
      lines.push(`     ID: ${user.sid}${poll}`)
    }
    lines.push('')
  }
  const onlineCount = userList.filter((user) => ['playing', 'online', 'away', 'snooze', 'busy'].includes(user.status)).length
  lines.push(`📊 在线: ${onlineCount} / 总数: ${userList.length}`)
  return lines.join('\n')
}

export function pollStr(nextTs: number, now: number): string {
  const seconds = Math.trunc(nextTs - now)
  return seconds < 60 ? `下次轮询${seconds}秒后` : `下次轮询${Math.floor(seconds / 60)}分钟后`
}

export interface PlayerStatusViewDeps {
  state: MonitorState
  clock: Clock
  steam: {
    fetchPlayerStatusesBatch(steamIds: readonly string[]): Promise<Map<string, PlayerSnapshot>>
    getChineseGameName(gameid: unknown, fallbackName?: string | null): Promise<string>
  }
  sessions: Pick<SessionService, 'startedAt'>
  displayName(steamId: string, fallback: string): string
}

export class PlayerStatusViewService {
  private readonly deps: PlayerStatusViewDeps

  constructor(deps: PlayerStatusViewDeps) {
    this.deps = deps
  }

  steamIdsForGroup(groupId: string): { direct: string[]; push: string[]; combined: string[] } {
    const direct = this.deps.state.steamIdsOf(groupId).map(pyStr)
    const push = [...this.deps.state.pushGroups]
      .filter(([, targets]) => targets.some((target) => pyStr(target) === groupId))
      .map(([sid]) => pyStr(sid))
    return { direct, push, combined: [...new Set([...direct, ...push])] }
  }

  primaryGroupOf(sid: string, fallback: string): string {
    return this.deps.state.primaryGroupOf(pyStr(sid)) ?? fallback
  }

  async buildRow(
    sid: string,
    status: PlayerSnapshot | null | undefined,
    options: { groupId: string; now?: number; extra?: Record<string, unknown> },
  ): Promise<PlayerRow> {
    const now = Math.trunc(options.now ?? this.deps.clock.nowSeconds())
    const name = this.deps.displayName(sid, pyTruthy(status?.name) ? pyStr(status!.name) : sid)
    const gameid = status?.gameid ?? null
    const game = status?.gameextrainfo ?? null
    const zhGameName = !isEmptyGameId(gameid) ? await this.deps.steam.getChineseGameName(gameid, game) : pyStr(game || '未知游戏')
    const startTime = !isEmptyGameId(gameid) ? this.deps.sessions.startedAt(options.groupId, sid, gameid) : null
    return buildPlayerRow({ sid, status, name, zhGameName, startTime, now, extra: options.extra })
  }

  async buildGroupRows(groupId: string, now?: number): Promise<PlayerRow[]> {
    const timestamp = Math.trunc(now ?? this.deps.clock.nowSeconds())
    const { direct, combined } = this.steamIdsForGroup(groupId)
    const statusMap = combined.length ? await this.deps.steam.fetchPlayerStatusesBatch(combined) : new Map<string, PlayerSnapshot>()
    const rows: PlayerRow[] = []
    for (const sid of combined) {
      const primary = direct.includes(sid) ? groupId : this.primaryGroupOf(sid, groupId)
      rows.push(await this.buildRow(sid, statusMap.get(sid), { groupId: primary, now: timestamp }))
    }
    return rows
  }

  async buildAllRows(now?: number): Promise<PlayerRow[]> {
    const timestamp = Math.trunc(now ?? this.deps.clock.nowSeconds())
    const allSids = [...this.deps.state.groupSteamIds.values()].flat()
    const statusMap = allSids.length ? await this.deps.steam.fetchPlayerStatusesBatch(allSids) : new Map<string, PlayerSnapshot>()
    const rows: PlayerRow[] = []
    for (const [groupId, steamIds] of this.deps.state.groupSteamIds) {
      const nextPoll = this.deps.state.nextPollTime.get(groupId)
      for (const sid of steamIds) {
        rows.push(await this.buildRow(sid, statusMap.get(sid), {
          groupId,
          now: timestamp,
          extra: { groupId, pollStr: pollStr(nextPoll?.get(sid) ?? timestamp, timestamp) },
        }))
      }
    }
    return rows
  }
}
