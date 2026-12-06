/**
 * Steam 成就查询与黑名单校验。
 *
 * 对应原插件 src/application/services/achievement_monitor.py 的查询部分；图片渲染已独立到
 * infrastructure/render/achievementCard.ts。轮询 / 结束补偿 / 通知编排在 achievementTracker.ts。
 */
import { pyStr, pyTruthy } from '../../domain/pyCompat.js'
import type { Clock } from '../ports/clock.js'
import type { Logger } from '../../infrastructure/logging/logger.js'
import type { HttpTransport } from '../../infrastructure/http/client.js'
import { isAbortError } from '../ports/clock.js'
import { AchievementBlacklistStore, REASON_FETCH_FAILED, REASON_NO_STATS, SOURCE_AUTO } from './blacklistStore.js'

export interface AchievementDetail {
  name: string
  description: string
  icon: string | null
  iconGray: string | null
  percent: number | null
  gameName?: string
  [key: string]: unknown
}

export type AchievementDetails = Record<string, AchievementDetail>

export interface AchievementServiceDeps {
  transport: HttpTransport
  apiBaseUrl: string
  apiKey: () => string
  clock: Clock
  logger: Logger
  blacklist: AchievementBlacklistStore
}

const TIMEOUT_MS = 15_000
const LANGUAGE_FALLBACKS = ['schinese', 'english', 'en'] as const

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

export class AchievementService {
  private readonly deps: AchievementServiceDeps
  private readonly initialAchievements = new Map<string, Set<string>>()
  private readonly detailsCache = new Map<string, AchievementDetails>()
  private blacklistVerified = false

  constructor(deps: AchievementServiceDeps) {
    this.deps = deps
  }

  get apiKey(): string {
    return this.deps.apiKey()
  }

  isBlacklisted(appid: unknown): boolean {
    return this.deps.blacklist.contains(appid)
  }

  addToBlacklist(
    appid: unknown,
    gameName = '',
    reason: typeof REASON_FETCH_FAILED | typeof REASON_NO_STATS = REASON_FETCH_FAILED,
  ): boolean {
    return this.deps.blacklist.add(appid, { reason, gameName, source: SOURCE_AUTO })
  }

  private url(path: string, params: Record<string, string>): string {
    return `${this.deps.apiBaseUrl.replace(/\/+$/, '')}${path}?${new URLSearchParams(params)}`
  }

  private async getJson(url: string, signal?: AbortSignal): Promise<{ status: number; data: unknown }> {
    const response = await this.deps.transport.request<string>({ url, timeoutMs: TIMEOUT_MS, responseType: 'text' }, signal)
    let data: unknown = null
    try {
      data = JSON.parse(response.data)
    } catch {
      data = null
    }
    return { status: response.status, data }
  }

  /**
   * 获取玩家已解锁成就 apiname 集合。
   * 返回 Set（可能为空）= 查询成功；返回 null = 隐私 / 网络失败 / 无成就统计。
   */
  async getPlayerAchievements(
    groupId: string,
    steamid: string,
    appid: number,
    gameName = '',
    signal?: AbortSignal,
  ): Promise<Set<string> | null> {
    if (this.deps.blacklist.contains(appid)) return null
    const apiKey = this.deps.apiKey()
    let sawNoStats = false
    for (const lang of LANGUAGE_FALLBACKS) {
      if (sawNoStats) break
      const url = this.url('/ISteamUserStats/GetPlayerAchievements/v1/', {
        key: apiKey,
        steamid,
        appid: pyStr(appid),
        l: lang,
      })
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const { status, data } = await this.getJson(url, signal)
          const stats = asRecord(asRecord(data).playerstats)
          if (status === 200) {
            if (pyTruthy(stats.success)) {
              const achievements = Array.isArray(stats.achievements) ? stats.achievements : []
              const unlocked = new Set<string>()
              for (const raw of achievements) {
                const achievement = asRecord(raw)
                if (achievement.achieved === 1 || achievement.achieved === true) {
                  unlocked.add(pyStr(achievement.apiname))
                }
              }
              return unlocked
            }
            const error = pyStr(stats.error || '').toLowerCase()
            if (error.includes('no stats')) {
              sawNoStats = true
              break
            }
            this.deps.logger.info(`[成就获取] appid=${appid} lang=${lang} success=false error=${pyStr(stats.error)}`)
          } else if (status === 401) {
            this.deps.logger.info(`[成就获取] 玩家 ${steamid} 游戏 ${appid} 成就隐私，跳过`)
            return null
          } else if (status === 400) {
            const error = pyStr(stats.error || '').toLowerCase()
            if (error.includes('no stats')) {
              sawNoStats = true
              break
            }
            this.deps.logger.warn(`[成就获取] appid=${appid} HTTP 400 非 no stats（${error || '未知'}）`)
          } else {
            this.deps.logger.warn(`[成就获取] appid=${appid} HTTP ${status} (第${attempt + 1}次, lang=${lang})`)
          }
        } catch (error) {
          if (signal?.aborted || isAbortError(error)) throw error
          this.deps.logger.warn(`[成就获取] appid=${appid} 请求异常: ${error} (第${attempt + 1}次, lang=${lang})`)
        }
      }
    }
    if (sawNoStats) {
      const name = gameName || this.deps.blacklist.nameOf(appid)
      const added = this.deps.blacklist.add(appid, { reason: REASON_NO_STATS, gameName: name, source: SOURCE_AUTO })
      this.deps.logger.info(
        `[成就黑名单] 游戏 ${appid} 无成就统计，已加入黑名单并跳过轮询${added ? '' : '（已存在，保留首次记录）'}`,
      )
    }
    void groupId
    return null
  }

  /** 获取游戏全部成就的详细信息；描述为空时自动尝试多语言。 */
  async getAchievementDetails(
    groupId: string,
    appid: number,
    lang = 'schinese',
    apiKey = '',
    steamid = '',
    signal?: AbortSignal,
  ): Promise<AchievementDetails> {
    if (this.deps.blacklist.contains(appid)) return {}
    const cacheKey = `${groupId}\u0000${appid}`
    const cached = this.detailsCache.get(cacheKey)
    if (cached) return cached
    const languages = [lang, 'schinese', 'english', 'en']
    let details: AchievementDetails = {}
    for (const tryLang of languages) {
      const schemaUrl = this.url('/ISteamUserStats/GetSchemaForGame/v2/', {
        appid: pyStr(appid),
        key: apiKey,
        l: tryLang,
      })
      try {
        const schemaResponse = await this.getJson(schemaUrl, signal)
        if (schemaResponse.status === 400) {
          // 降级：用玩家成就接口补详情（通常发生在无 schema 的游戏）
          if (!apiKey || !steamid) return {}
          for (const fallbackLang of languages) {
            const fallbackUrl = this.url('/ISteamUserStats/GetPlayerAchievements/v1/', {
              key: apiKey,
              steamid,
              appid: pyStr(appid),
              l: fallbackLang,
            })
            const fallback = await this.getJson(fallbackUrl, signal)
            if (fallback.status !== 200) continue
            const stats = asRecord(asRecord(fallback.data).playerstats)
            if (!Array.isArray(stats.achievements)) continue
            for (const raw of stats.achievements) {
              const achievement = asRecord(raw)
              const apiName = pyStr(achievement.apiname)
              details[apiName] = {
                name: pyStr(achievement.name ?? apiName),
                description: pyStr(achievement.description ?? ''),
                icon: null,
                iconGray: null,
                percent: null,
              }
            }
            if (stats.achievements.some((raw) => pyTruthy(asRecord(raw).description))) break
          }
          return details
        }
        if (schemaResponse.status !== 200) continue
        const schema = asRecord(schemaResponse.data)
        const game = asRecord(schema.game)
        const available = asRecord(game.availableGameStats)
        const achievements = Array.isArray(available.achievements) ? available.achievements : []
        const normalized: AchievementDetails = {}
        for (const raw of achievements) {
          const achievement = asRecord(raw)
          const apiName = pyStr(achievement.name)
          normalized[apiName] = {
            name: pyStr(achievement.displayName ?? apiName),
            description: pyStr(achievement.description ?? ''),
            icon: this.iconUrl(appid, achievement.icon),
            iconGray: this.iconUrl(appid, achievement.icongray),
            percent: null,
          }
        }
        const statsUrl = this.url('/ISteamUserStats/GetGlobalAchievementPercentagesForApp/v2/', { gameid: pyStr(appid) })
        const statsResponse = await this.getJson(statsUrl, signal)
        const percentages: Record<string, unknown> = {}
        if (statsResponse.status === 200) {
          const stats = asRecord(asRecord(statsResponse.data).achievementpercentages)
          for (const raw of Array.isArray(stats.achievements) ? stats.achievements : []) {
            const achievement = asRecord(raw)
            percentages[pyStr(achievement.name)] = achievement.percent
          }
        }
        details = normalized
        for (const [apiName, detail] of Object.entries(details)) detail.percent = (percentages[apiName] as number | null | undefined) ?? null
        if (Object.values(normalized).some((detail) => pyTruthy(detail.description))) break
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) throw error
        this.deps.logger.warn(`获取成就详细信息异常: ${error}`)
      }
    }
    this.detailsCache.set(cacheKey, details)
    return details
  }

  private iconUrl(appid: number, value: unknown): string | null {
    const text = pyStr(value ?? '')
    if (!text) return null
    if (text.startsWith('http://') || text.startsWith('https://')) return text
    return `https://cdn.akamai.steamstatic.com/steamcommunity/public/images/apps/${appid}/${text}.jpg`
  }

  /** 与上次快照比较，返回新解锁的成就，并更新内存基线。 */
  async checkNewAchievements(
    apiKey: string,
    groupId: string,
    steamid: string,
    appid: number,
    playerName: string,
    gameName: string,
    signal?: AbortSignal,
  ): Promise<Set<string>> {
    void apiKey
    void playerName
    const current = await this.getPlayerAchievements(groupId, steamid, appid, gameName, signal)
    if (current === null) return new Set()
    const key = `${groupId}\u0000${steamid}\u0000${appid}`
    const initial = this.initialAchievements.get(key) ?? new Set<string>()
    const unlocked = new Set([...current].filter((item) => !initial.has(item)))
    this.initialAchievements.set(key, new Set(current))
    return unlocked
  }

  clearGameAchievements(groupId: string, steamid: string, appid: string): void {
    this.initialAchievements.delete(`${groupId}\u0000${steamid}\u0000${appid}`)
  }

  /** 首次启动校验历史黑名单：游戏本身有成就的自动条目移出；手动条目永不移出。 */
  async verifyBlacklistOnce(signal?: AbortSignal): Promise<void> {
    if (this.blacklistVerified) return
    try {
      const removed: string[] = []
      for (const [appid, meta] of this.deps.blacklist.items()) {
        if (meta.source === 'manual') continue
        const { status, data } = await this.getJson(
          this.url('/ISteamUserStats/GetGlobalAchievementPercentagesForApp/v2/', { gameid: appid }),
          signal,
        )
        const achievements = asRecord(asRecord(data).achievementpercentages).achievements
        if (status === 200 && Array.isArray(achievements) && achievements.length) removed.push(appid)
        await this.deps.clock.sleep(300, signal)
      }
      if (removed.length) {
        this.deps.blacklist.remove(removed)
        this.deps.logger.info(`[成就黑名单校验] 移出 ${removed.length} 个历史误拉黑游戏（本身有成就）: ${removed}`)
      } else {
        this.deps.logger.info('[成就黑名单校验] 未发现历史误拉黑条目')
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error
      this.deps.logger.warn(`[成就黑名单校验] 校验异常: ${error}`)
    } finally {
      this.blacklistVerified = true
    }
  }

  /** 删除黑名单条目后同步清理失败计数与成就详情缓存。 */
  purgeRuntimeState(appids: readonly unknown[], failCount: Map<string, number>): void {
    const wanted = new Set(appids.map(pyStr))
    for (const key of [...failCount.keys()]) {
      const gameid = key.split('\u0000')[0]!
      if (wanted.has(gameid)) failCount.delete(key)
    }
    for (const key of [...this.detailsCache.keys()]) {
      const appid = key.split('\u0000')[1]!
      if (wanted.has(appid)) this.detailsCache.delete(key)
    }
  }
}
