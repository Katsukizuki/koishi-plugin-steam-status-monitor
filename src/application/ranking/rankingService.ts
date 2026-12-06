/**
 * 游玩分钟账本：日聚合、单局记录、跨群去重。不负责出图或推送范围。
 *
 * 对应原插件 src/application/services/ranking.py。日界是本地时间 04:00（凌晨 4 点前算前一天）。
 * 聚合结果里的平局顺序取决于记录的插入顺序，所以这里一律用 Map 而不是普通对象
 * （JS 对象会把整数样式的键——例如 17 位的 SteamID——按数值重排）。
 */
import type { Clock } from '../ports/clock.js'
import type { Logger } from '../../infrastructure/logging/logger.js'
import { pyFixed, pyStr, pyTruthy } from '../../domain/pyCompat.js'

const UNKNOWN_GAME_NAME = '未知游戏'
/** 同一 (玩家, 游戏) 在这段时间内的多次结算只记一次。 */
const DEDUPE_WINDOW_SECONDS = 300
/** 日聚合保留 30 天，单局记录保留 90 天。 */
export const PLAY_RECORD_RETENTION_DAYS = 30
export const SESSION_RECORD_RETENTION_DAYS = 90

export interface GameMinutes {
  name: string
  minutes: number
}

/** day → SteamID → gameid → 累计分钟。 */
export type PlayRecords = Map<string, Map<string, Map<string, GameMinutes>>>

export interface SessionRecord {
  sessionId: string
  gameid: string
  gameName: string
  startTime: number
  endTime: number
  /** 保留两位小数（按 Python round 的规则）。 */
  durationMin: number
  date: string
  groupId: string
}

export interface RankGame extends GameMinutes {
  gameid: string
}

export interface RankRow {
  sid: string
  name: string
  totalMinutes: number
  games: RankGame[]
}

const pad2 = (value: number): string => String(value).padStart(2, '0')

/** 按墙钟做日期加减（与 Python 的 naive datetime 算术一致）。 */
export function addDays(date: Date, days: number): Date {
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate() + days,
    date.getHours(),
    date.getMinutes(),
    date.getSeconds(),
    date.getMilliseconds(),
  )
}

export const ymd = (date: Date): string => `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`

function normalizeName(value: unknown): string {
  // 原实现兼容 tuple / list 形态的名字（取第一个）
  const first = Array.isArray(value) ? (value.length ? value[0] : null) : value
  return pyTruthy(first) ? pyStr(first) : UNKNOWN_GAME_NAME
}

export class RankingService {
  private readonly playRecords: PlayRecords = new Map()
  private readonly sessionRecords = new Map<string, SessionRecord[]>()
  private sessionDirty = false
  private readonly recordedQuitCache = new Map<string, number>()
  private readonly clock: Clock
  private readonly logger: Logger

  constructor(options: { clock: Clock; logger: Logger }) {
    this.clock = options.clock
    this.logger = options.logger
  }

  /** 当天的日键；offsetDays 为负表示往前数。 */
  dayKey(offsetDays = 0, now?: Date): string {
    let current = now ?? this.clock.nowDate()
    if (current.getHours() < 4) current = addDays(current, -1)
    return ymd(addDays(current, offsetDays))
  }

  /** 一局结束：先写单局记录，再累加到当天的日聚合。 */
  recordClosed(
    sid: string,
    gameid: string,
    gameName: string,
    startedAt: number,
    endedAt: number | null,
    durationMin: number,
    groupId: string,
  ): void {
    this.recordSession({ sid, gameid, gameName, startTime: startedAt, endTime: endedAt, durationMin, groupId })
    this.recordPlaytime(sid, gameid, gameName, durationMin)
  }

  recordSession(input: {
    sid: string
    gameid: string
    gameName: string
    startTime: number | null
    endTime: number | null
    durationMin: number
    groupId: string
  }): void {
    const { gameid, durationMin } = input
    if (durationMin <= 0 || pyTruthy(gameid) === false) return
    const dateStr = this.dayKey(0)
    const startTimestamp = pyTruthy(input.startTime) ? Math.trunc(Number(input.startTime)) : 0
    const endTimestamp = pyTruthy(input.endTime) ? Math.trunc(Number(input.endTime)) : 0
    const sessionId = `${dateStr}_${startTimestamp}_${gameid}`
    const sid = pyStr(input.sid)
    let sessions = this.sessionRecords.get(sid)
    if (!sessions) {
      sessions = []
      this.sessionRecords.set(sid, sessions)
    }
    if (sessions.some((item) => item.sessionId === sessionId)) return
    sessions.push({
      sessionId,
      gameid: pyStr(gameid),
      gameName: pyStr(input.gameName),
      startTime: startTimestamp,
      endTime: endTimestamp,
      durationMin: Number(pyFixed(Number(durationMin), 2)),
      date: dateStr,
      groupId: pyStr(input.groupId),
    })
    this.sessionDirty = true
  }

  recordPlaytime(sid: string, gameid: string, gameName: unknown, durationMin: number): void {
    try {
      if (durationMin <= 0 || pyTruthy(gameid) === false) return
      const name = normalizeName(gameName)
      const cacheKey = `${pyStr(sid)}\u0000${pyStr(gameid)}`
      const now = this.clock.nowSeconds()
      const lastTs = this.recordedQuitCache.get(cacheKey) ?? 0
      if (now - lastTs < DEDUPE_WINDOW_SECONDS) {
        this.logger.debug(`[排行榜] 去重跳过: ${sid} ${name} (上次记录${Math.trunc(now - lastTs)}秒前)`)
        return
      }
      this.recordedQuitCache.set(cacheKey, now)
      const todayKey = this.dayKey(0)
      let day = this.playRecords.get(todayKey)
      if (!day) {
        day = new Map()
        this.playRecords.set(todayKey, day)
      }
      const sidKey = pyStr(sid)
      let games = day.get(sidKey)
      if (!games) {
        games = new Map()
        day.set(sidKey, games)
      }
      const gid = pyStr(gameid)
      let entry = games.get(gid)
      if (!entry) {
        entry = { name, minutes: 0 }
        games.set(gid, entry)
      }
      entry.minutes += Math.trunc(durationMin)
      entry.name = name
      this.logger.info(`[排行榜] 记录游玩时长: ${sid} ${name} +${Math.trunc(durationMin)}分钟`)
      for (const [key, ts] of [...this.recordedQuitCache]) {
        if (now - ts > 600) this.recordedQuitCache.delete(key)
      }
    } catch (error) {
      this.logger.error(`[排行榜] 记录游玩时长异常: ${error instanceof Error ? error.message : pyStr(error)}`)
    }
  }

  /** 汇总最近 days 天（以 baseDayOffset 那天为基准往前数）内指定玩家的游玩时长，按总时长降序。 */
  aggregate(days = 1, sids?: Iterable<string>, baseDayOffset = 0): RankRow[] {
    try {
      const baseDate = this.parseDayKey(this.dayKey(baseDayOffset))
      const dateKeys: string[] = []
      for (let index = 0; index < days; index++) dateKeys.push(ymd(addDays(baseDate, -index)))

      const targetSids = new Set([...(sids ?? [])].map(pyStr))
      if (targetSids.size === 0) return []

      const merged = new Map<string, Map<string, GameMinutes>>()
      for (const dateKey of dateKeys) {
        const dayData = this.playRecords.get(dateKey)
        if (!dayData) continue
        for (const [sid, games] of dayData) {
          if (!targetSids.has(sid)) continue
          let mergedGames = merged.get(sid)
          if (!mergedGames) {
            mergedGames = new Map()
            merged.set(sid, mergedGames)
          }
          for (const [gid, info] of games) {
            const rawName = normalizeName(info.name)
            let entry = mergedGames.get(gid)
            if (!entry) {
              entry = { name: rawName, minutes: 0 }
              mergedGames.set(gid, entry)
            }
            entry.minutes += info.minutes ?? 0
            entry.name = info.name ?? entry.name
          }
        }
      }

      const rankList: RankRow[] = []
      for (const [sid, games] of merged) {
        const values = [...games.values()]
        const total = values.reduce((sum, game) => sum + game.minutes, 0)
        if (total <= 0) continue
        // 稳定排序：时长相同的游戏保持记录顺序
        const gameList: RankGame[] = [...games.entries()]
          .map(([gameid, game]) => ({ name: game.name, minutes: game.minutes, gameid }))
          .sort((a, b) => b.minutes - a.minutes)
        rankList.push({ sid, name: gameList.length ? gameList[0]!.name : sid, totalMinutes: total, games: gameList })
      }
      return rankList.sort((a, b) => b.totalMinutes - a.totalMinutes)
    } catch (error) {
      this.logger.error(`[排行榜] 聚合数据异常: ${error instanceof Error ? error.message : pyStr(error)}`)
      return []
    }
  }

  /** 某群相关的全部 SteamID（主监控 + 分发路由）；不传群号时返回所有群的并集。 */
  targetSids(
    groupSteamIds: ReadonlyMap<string, readonly string[]>,
    pushGroups: ReadonlyMap<string, readonly string[]>,
    groupId?: string | null,
  ): Set<string> {
    if (pyTruthy(groupId)) {
      const result = new Set(groupSteamIds.get(pyStr(groupId)) ?? [])
      for (const [sid, targets] of pushGroups) {
        if (targets.some((target) => pyStr(target) === pyStr(groupId))) result.add(sid)
      }
      return result
    }
    const sids = new Set<string>()
    for (const groupIds of groupSteamIds.values()) {
      for (const sid of groupIds) sids.add(sid)
    }
    return sids
  }

  /** 保存前清理过期的日聚合（对应原实现 _save_play_records 里的清理）。 */
  prunePlayRecords(now?: Date): void {
    const cutoff = ymd(addDays(now ?? this.clock.nowDate(), -PLAY_RECORD_RETENTION_DAYS))
    for (const key of [...this.playRecords.keys()]) {
      if (key < cutoff) this.playRecords.delete(key)
    }
  }

  /** 保存前清理过期的单局记录（对应原实现 _save_session_records 里的清理）。 */
  pruneSessionRecords(now?: Date): void {
    const cutoff = ymd(addDays(now ?? this.clock.nowDate(), -SESSION_RECORD_RETENTION_DAYS))
    for (const [sid, sessions] of this.sessionRecords) {
      this.sessionRecords.set(sid, sessions.filter((session) => (session.date ?? '') >= cutoff))
    }
  }

  get hasDirtySessions(): boolean {
    return this.sessionDirty
  }

  /** 会话记录是否已落盘（由持久化协调器在保存后调用）。 */
  markSessionsSaved(): void {
    this.sessionDirty = false
  }

  // ---------- 持久化：Map 与 JSON 形态互转 ----------

  playRecordsToJson(): Record<string, Record<string, Record<string, GameMinutes>>> {
    return playRecordsToJson(this.playRecords)
  }

  loadPlayRecords(json: unknown): void {
    this.playRecords.clear()
    for (const [day, sids] of playRecordsFromJson(json)) this.playRecords.set(day, sids)
  }

  sessionRecordsToJson(): Record<string, SessionRecord[]> {
    return Object.fromEntries(this.sessionRecords)
  }

  loadSessionRecords(json: unknown): void {
    this.sessionRecords.clear()
    if (typeof json !== 'object' || json === null) return
    for (const [sid, list] of Object.entries(json as Record<string, unknown>)) {
      if (Array.isArray(list)) this.sessionRecords.set(sid, list as SessionRecord[])
    }
  }

  /** 读取账本内容（测试与 Web 管理台用）。 */
  get playRecordsView(): PlayRecords {
    return this.playRecords
  }

  get sessionRecordsView(): ReadonlyMap<string, SessionRecord[]> {
    return this.sessionRecords
  }

  private parseDayKey(dayKey: string): Date {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey)
    if (!match) throw new Error(`unrecognized day key: ${dayKey}`)
    return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  }
}

type PlayRecordsJson = Record<string, Record<string, Record<string, GameMinutes>>>

export function playRecordsToJson(records: PlayRecords): PlayRecordsJson {
  const out: PlayRecordsJson = {}
  for (const [day, sids] of records) {
    const dayJson: Record<string, Record<string, GameMinutes>> = {}
    out[day] = dayJson
    for (const [sid, games] of sids) {
      const gamesJson: Record<string, GameMinutes> = {}
      dayJson[sid] = gamesJson
      for (const [gid, info] of games) gamesJson[gid] = { name: info.name, minutes: info.minutes }
    }
  }
  return out
}

export function playRecordsFromJson(json: unknown): PlayRecords {
  const records: PlayRecords = new Map()
  if (typeof json !== 'object' || json === null) return records
  for (const [day, sids] of Object.entries(json as Record<string, unknown>)) {
    if (typeof sids !== 'object' || sids === null) continue
    const dayMap = new Map<string, Map<string, GameMinutes>>()
    records.set(day, dayMap)
    for (const [sid, games] of Object.entries(sids as Record<string, unknown>)) {
      if (typeof games !== 'object' || games === null) continue
      const gamesMap = new Map<string, GameMinutes>()
      dayMap.set(sid, gamesMap)
      for (const [gid, info] of Object.entries(games as Record<string, unknown>)) {
        if (typeof info !== 'object' || info === null) continue
        const record = info as Record<string, unknown>
        gamesMap.set(gid, { name: normalizeName(record.name ?? UNKNOWN_GAME_NAME), minutes: Number(record.minutes ?? 0) })
      }
    }
  }
  return records
}
