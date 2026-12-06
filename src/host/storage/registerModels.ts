/** 注册 12 张 Minato 表；重复注册安全，热重载不会重建或清空数据。 */
import type { Database } from '@cordisjs/plugin-database'
import './models.js'

export function registerMonitorModels(database: Database): void {
  database.extend('steam_monitor_group', {
    groupId: 'string',
    platform: 'string',
    selfId: 'string',
    channelId: 'string',
    guildId: 'string',
    monitorOn: 'boolean',
    achievementOn: 'boolean',
  }, { primary: 'groupId' })
  database.extend('steam_monitor_player', {
    groupId: 'string',
    steamId: 'string',
    role: 'string',
  }, { primary: ['groupId', 'steamId'], unique: [['groupId', 'steamId']] })
  database.extend('steam_monitor_binding', {
    platform: 'string',
    userId: 'string',
    steamId: 'string',
    nickname: 'string',
  }, { primary: ['platform', 'userId'], unique: [['platform', 'userId']] })
  database.extend('steam_monitor_player_state', {
    groupId: 'string',
    steamId: 'string',
    state: 'object',
    quitTimes: 'object',
    recentGames: 'array',
    updatedAt: 'integer',
  }, { primary: ['groupId', 'steamId'], unique: [['groupId', 'steamId']] })
  database.extend('steam_monitor_session', {
    groupId: 'string',
    steamId: 'string',
    gameId: 'string',
    state: 'string',
    startedAt: 'integer',
    exitDeadline: 'integer',
    exitedAt: 'integer',
    closedAt: 'integer',
    playerName: 'string',
    gameName: 'string',
    avatarUrl: 'string',
  }, { primary: ['groupId', 'steamId'], unique: [['groupId', 'steamId']] })
  database.extend('steam_monitor_presence', {
    steamId: 'string',
    onlineSince: 'integer',
    pending: 'object',
  }, { primary: 'steamId' })
  database.extend('steam_monitor_play_daily', {
    day: 'string',
    steamId: 'string',
    gameId: 'string',
    name: 'string',
    minutes: 'integer',
  }, { primary: ['day', 'steamId', 'gameId'], unique: [['day', 'steamId', 'gameId']] })
  database.extend('steam_monitor_session_record', {
    sessionId: 'string',
    steamId: 'string',
    gameId: 'string',
    gameName: 'string',
    startedAt: 'integer',
    endedAt: 'integer',
    duration: 'float',
    day: 'string',
    groupId: 'string',
  }, { primary: 'sessionId' })
  database.extend('steam_monitor_owned_games', {
    steamId: 'string',
    ids: 'array',
    baselineAt: 'integer',
    lastOkAt: 'integer',
    failCount: 'integer',
    grace: 'object',
    pending: 'array',
    recent: 'array',
  }, { primary: 'steamId' })
  database.extend('steam_monitor_achievement_blacklist', {
    appId: 'string',
    gameName: 'string',
    addedAt: 'integer',
    reason: 'string',
    source: 'string',
  }, { primary: 'appId' })
  database.extend('steam_monitor_rank_push', {
    groupId: 'string',
    enabled: 'boolean',
  }, { primary: 'groupId' })
  database.extend('steam_monitor_setting', {
    key: 'string',
    value: 'object',
  }, { primary: 'key' })
}
