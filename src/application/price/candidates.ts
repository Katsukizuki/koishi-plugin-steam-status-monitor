/**
 * 价格查询候选会话（price_candidates.py 的 TypeScript 移植）。
 * 每个会话只保留一份未选择的候选；有效期内不覆盖，过期后由选号拦截器消费。
 */
import type { ItadGame } from '../../infrastructure/itad/client.js'

export const PRICE_CANDIDATE_TTL_SECONDS = 180

export interface PriceCandidateQuery {
  queryId: string
  createdAt: number
  expiresAt: number
  sessionKey: string
  games: ItadGame[]
}

export class PriceCandidateCache {
  private readonly now: () => number
  private readonly items = new Map<string, PriceCandidateQuery>()
  private sequence = 0

  constructor(clock: () => number = () => performance.now() / 1000) {
    this.now = clock
  }

  get(sessionKey: string): PriceCandidateQuery | null {
    const item = this.items.get(sessionKey)
    if (!item || item.expiresAt <= this.now()) return null
    return item
  }

  hasExpired(sessionKey: string): boolean {
    const item = this.items.get(sessionKey)
    return item !== undefined && item.expiresAt <= this.now()
  }

  takeExpired(sessionKey: string): PriceCandidateQuery | null {
    const item = this.items.get(sessionKey)
    if (!item || item.expiresAt > this.now()) return null
    this.items.delete(sessionKey)
    return item
  }

  put(sessionKey: string, games: readonly ItadGame[]): PriceCandidateQuery {
    const current = this.get(sessionKey)
    if (current) return current
    const now = this.now()
    this.sequence += 1
    const item: PriceCandidateQuery = {
      queryId: String(this.sequence).padStart(4, '0'),
      createdAt: now,
      expiresAt: now + PRICE_CANDIDATE_TTL_SECONDS,
      sessionKey,
      games: [...games],
    }
    this.items.set(sessionKey, item)
    return item
  }

  pop(sessionKey: string): PriceCandidateQuery | null {
    const item = this.items.get(sessionKey) ?? null
    this.items.delete(sessionKey)
    return item
  }

  clear(): void {
    this.items.clear()
  }
}
