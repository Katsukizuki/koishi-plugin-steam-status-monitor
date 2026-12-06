/**
 * Minato 数据表。字段名沿用计划中的 steam_monitor_ 前缀，时间戳均为 Unix 毫秒整数。
 * 本模块是 host/ 与数据库 ORM 的唯一接触点；应用层只认识 MonitorStore 端口。
 */
import type { NotifyTarget } from '../../domain/notifyTarget.js'

export interface SteamMonitorGroup {
  groupId: string
  platform: string
  selfId: string
  channelId: string
  guildId: string | null
  monitorOn: boolean
  achievementOn: boolean
}

export interface SteamMonitorPlayer {
  groupId: string
  steamId: string
  role: 'primary' | 'route'
}

export interface SteamMonitorBinding {
  platform: string
  userId: string
  steamId: string
  nickname: string
}

export interface SteamMonitorPlayerState {
  groupId: string
  steamId: string
  state: Record<string, unknown>
  quitTimes: Record<string, unknown>
  recentGames: string[]
  updatedAt: number
}

export interface SteamMonitorSession {
  groupId: string
  steamId: string
  gameId: string
  state: string
  startedAt: number
  exitDeadline: number | null
  exitedAt: number | null
  closedAt: number | null
  playerName: string
  gameName: string
  avatarUrl: string | null
}

export interface SteamMonitorPresence {
  steamId: string
  onlineSince: number | null
  pending: Record<string, unknown>
}

export interface SteamMonitorPlayDaily {
  day: string
  steamId: string
  gameId: string
  name: string
  minutes: number
}

export interface SteamMonitorSessionRecord {
  sessionId: string
  steamId: string
  gameId: string
  gameName: string
  startedAt: number
  endedAt: number
  duration: number
  day: string
  groupId: string
}

export interface SteamMonitorOwnedGames {
  steamId: string
  ids: number[]
  baselineAt: number
  lastOkAt: number
  failCount: number
  grace: Record<string, unknown>
  pending: Record<string, unknown>[]
  recent: Record<string, unknown>[]
}

export interface SteamMonitorAchievementBlacklist {
  appId: string
  gameName: string
  addedAt: number
  reason: string
  source: string
}

export interface SteamMonitorRankPush {
  groupId: string
  enabled: boolean
}

export interface SteamMonitorSetting {
  key: string
  value: Record<string, unknown>
}

/** 仅供数据库类型声明使用，避免模型文件依赖完整投递目标结构。 */
export type SteamMonitorTarget = NotifyTarget

declare module '@cordisjs/plugin-database' {
  interface Tables {
    steam_monitor_group: SteamMonitorGroup
    steam_monitor_player: SteamMonitorPlayer
    steam_monitor_binding: SteamMonitorBinding
    steam_monitor_player_state: SteamMonitorPlayerState
    steam_monitor_session: SteamMonitorSession
    steam_monitor_presence: SteamMonitorPresence
    steam_monitor_play_daily: SteamMonitorPlayDaily
    steam_monitor_session_record: SteamMonitorSessionRecord
    steam_monitor_owned_games: SteamMonitorOwnedGames
    steam_monitor_achievement_blacklist: SteamMonitorAchievementBlacklist
    steam_monitor_rank_push: SteamMonitorRankPush
    steam_monitor_setting: SteamMonitorSetting
  }
}
