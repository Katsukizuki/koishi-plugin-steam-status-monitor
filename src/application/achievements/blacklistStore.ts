/**
 * 成就查询黑名单（v2）的存储边界。
 *
 * 对应原插件 src/infrastructure/persistence/achievement_blacklist_store.py 的 v2 部分。
 * 原实现把 JSON 文件当唯一事实来源；这里改为注入仓库，宿主层用 minato 实现，测试用内存仓库。
 * 不移植 v1 列表迁移 / 损坏文件隔离：首版全新开始，没有历史数据。
 */
import { pyStr } from '../../domain/pyCompat.js'
import { normalizeAppid } from '../../domain/monitoring/gameFilter.js'
import type { Clock } from '../../application/ports/clock.js'

export const REASON_NO_STATS = 'no_stats'
export const REASON_FETCH_FAILED = 'fetch_failed_10x'
export const REASON_MANUAL = 'manual'
export const REASON_LEGACY = 'legacy'
export const SOURCE_AUTO = 'auto'
export const SOURCE_MANUAL = 'manual'
export const SOURCE_LEGACY = 'legacy'

export interface BlacklistEntry {
  gameName: string
  addedAt: number
  reason: string
  source: string
}

/** 仓库行带上主键 appid。 */
export interface BlacklistRecord extends BlacklistEntry {
  appid: string
}

/** 黑名单仓库：整表读写，由宿主层落到 achievement_blacklist 表。 */
export interface AchievementBlacklistRepository {
  load(): Promise<BlacklistRecord[]>
  save(entries: readonly BlacklistRecord[]): Promise<void>
}

export class InMemoryAchievementBlacklistRepository implements AchievementBlacklistRepository {
  private entries: BlacklistRecord[] = []

  async load(): Promise<BlacklistRecord[]> {
    return this.entries.map((entry) => ({ ...entry }))
  }

  async save(entries: readonly BlacklistRecord[]): Promise<void> {
    this.entries = entries.map((entry) => ({ ...entry }))
  }
}

export interface AchievementBlacklistStoreOptions {
  repository: AchievementBlacklistRepository
  clock: Clock
  logger: { warn(message: string, ...args: unknown[]): void; info(message: string, ...args: unknown[]): void }
  nameResolver?: (appid: string) => string
}

export class AchievementBlacklistStore {
  private readonly repository: AchievementBlacklistRepository
  private readonly clock: Clock
  private readonly logger: AchievementBlacklistStoreOptions['logger']
  private readonly resolver: (appid: string) => string
  private readonly entries = new Map<string, BlacklistEntry>()
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(options: AchievementBlacklistStoreOptions) {
    this.repository = options.repository
    this.clock = options.clock
    this.logger = options.logger
    this.resolver = options.nameResolver ?? (() => '')
  }

  /** 启动时加载；仓库失败时按空名单继续，避免阻断插件加载。 */
  async load(strict = false): Promise<void> {
    try {
      const records = await this.repository.load()
      this.entries.clear()
      for (const record of records) {
        const key = normalizeAppid(record.appid)
        if (!key) continue
        this.entries.set(key, {
          gameName: pyStr(record.gameName ?? '').trim(),
          addedAt: Math.max(0, Math.trunc(Number(record.addedAt) || 0)),
          reason: pyStr(record.reason || REASON_MANUAL).trim() || REASON_MANUAL,
          source: pyStr(record.source || SOURCE_AUTO).trim() || SOURCE_AUTO,
        })
      }
    } catch (error) {
      this.logger.warn(`[成就黑名单] 读取失败，按空名单继续: ${error}`)
      this.entries.clear()
      if (strict) throw error
    }
  }

  /** 串行原子保存；失败返回 false，不留下半写状态。 */
  save(): Promise<boolean> {
    const records = [...this.entries].map(([appid, entry]) => ({ appid, ...entry }))
    const write = this.writeQueue.then(async () => {
      try {
        await this.repository.save(records)
        return true
      } catch (error) {
        this.logger.warn(`[成就黑名单] 保存失败: ${error}`)
        return false
      }
    })
    this.writeQueue = write.then(() => undefined)
    return write
  }

  async whenIdle(): Promise<void> {
    await this.writeQueue
  }

  contains(appid: unknown): boolean {
    const key = normalizeAppid(appid)
    return key !== null && this.entries.has(key)
  }

  add(
    appid: unknown,
    options: { reason?: string; gameName?: string; source?: string; addedAt?: number | null } = {},
  ): boolean {
    const key = normalizeAppid(appid)
    if (!key) return false
    const name = pyStr(options.gameName ?? '').trim()
    const source = options.source ?? SOURCE_MANUAL
    const existing = this.entries.get(key)
    if (existing) {
      let changed = false
      if (name && !existing.gameName) {
        existing.gameName = name
        changed = true
      }
      // 手动加入优先：保留首次时间，但升级原因与来源，供历史校验跳过
      if (source === SOURCE_MANUAL && existing.source !== SOURCE_MANUAL) {
        existing.source = SOURCE_MANUAL
        existing.reason = REASON_MANUAL
        changed = true
      }
      if (changed) void this.save()
      return false
    }
    this.entries.set(key, {
      gameName: name,
      addedAt: options.addedAt !== null && options.addedAt !== undefined ? Math.max(0, Math.trunc(Number(options.addedAt) || 0)) : this.clock.nowSeconds(),
      reason: pyStr(options.reason || REASON_MANUAL),
      source: pyStr(source || SOURCE_MANUAL),
    })
    void this.save()
    return true
  }

  remove(appids: readonly unknown[]): { removed: string[]; missing: string[] } {
    const requested: string[] = []
    for (const raw of appids) {
      const key = normalizeAppid(raw)
      if (key && !requested.includes(key)) requested.push(key)
    }
    const removed: string[] = []
    const missing: string[] = []
    for (const key of requested) {
      if (this.entries.delete(key)) removed.push(key)
      else missing.push(key)
    }
    if (removed.length) void this.save()
    return { removed, missing }
  }

  clear(): number {
    const count = this.entries.size
    if (count) {
      this.entries.clear()
      void this.save()
    }
    return count
  }

  /** 加入时间倒序；未知时间（0）排最后，再按 AppID 升序。 */
  items(): [string, BlacklistEntry][] {
    return [...this.entries].sort(([a, am], [b, bm]) => {
      const addedA = am.addedAt || 0
      const addedB = bm.addedAt || 0
      if (!addedA && !addedB) return Number(a) - Number(b)
      if (!addedA) return 1
      if (!addedB) return -1
      return addedB - addedA || Number(a) - Number(b)
    })
  }

  appidSet(): Set<string> {
    return new Set(this.entries.keys())
  }

  nameOf(appid: unknown): string {
    const key = normalizeAppid(appid)
    if (!key) return ''
    return this.entries.get(key)?.gameName || pyStr(this.resolver(key) ?? '').trim()
  }

  backfillNames(resolver?: (appid: string) => string): number {
    const resolve = resolver ?? this.resolver
    let filled = 0
    for (const [appid, entry] of this.entries) {
      if (entry.gameName) continue
      const name = pyStr(resolve(appid) ?? '').trim()
      if (name) {
        entry.gameName = name
        filled++
      }
    }
    if (filled) void this.save()
    return filled
  }

  updateNames(mapping: ReadonlyMap<string, unknown> | Record<string, unknown>): number {
    const entries = mapping instanceof Map ? [...mapping] : Object.entries(mapping)
    let filled = 0
    for (const [rawAppid, rawName] of entries) {
      const key = normalizeAppid(rawAppid)
      const name = pyStr(rawName ?? '').trim()
      if (!key || !name) continue
      const entry = this.entries.get(key)
      if (!entry || entry.gameName) continue
      entry.gameName = name
      filled++
    }
    if (filled) void this.save()
    return filled
  }
}
