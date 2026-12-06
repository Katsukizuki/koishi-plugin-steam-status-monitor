/** Minato 成就黑名单仓库；记录以 AppID 字符串为主键，禁止整数精度丢失。 */
import type { Database } from '@cordisjs/plugin-database'
import type { AchievementBlacklistRepository, BlacklistRecord } from '../../application/achievements/blacklistStore.js'

export class MinatoAchievementBlacklistRepository implements AchievementBlacklistRepository {
  constructor(private readonly database: Database) {}

  async load(): Promise<BlacklistRecord[]> {
    return (await this.database.get('steam_monitor_achievement_blacklist', {})).map((row) => ({
      appid: row.appId, gameName: row.gameName, addedAt: row.addedAt, reason: row.reason, source: row.source,
    }))
  }

  async save(entries: readonly BlacklistRecord[]): Promise<void> {
    await this.database.remove('steam_monitor_achievement_blacklist', {})
    for (const entry of entries) {
      await this.database.create('steam_monitor_achievement_blacklist', {
        appId: entry.appid,
        gameName: entry.gameName,
        addedAt: entry.addedAt,
        reason: entry.reason,
        source: entry.source,
      })
    }
  }
}
