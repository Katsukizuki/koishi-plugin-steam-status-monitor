/** 价格候选选号：只消费当前会话的未过期候选，非数字消息原样放行。 */
import { PriceCandidateCache, type PriceCandidateQuery } from './candidates.js'

export type PriceSelectionResult =
  | { consumed: false; expired: PriceCandidateQuery | null }
  | { consumed: true; selected: PriceCandidateQuery; index: number }

export class PriceSelectionService {
  constructor(private readonly cache: PriceCandidateCache) {}

  intercept(sessionKey: string, content: string): PriceSelectionResult {
    const expired = this.cache.takeExpired(sessionKey)
    const candidate = this.cache.get(sessionKey)
    const text = String(content ?? '').trim()
    if (!candidate || !/^\d+$/.test(text)) return { consumed: false, expired }
    const index = Number(text)
    if (!Number.isSafeInteger(index) || index < 1 || index > candidate.games.length) return { consumed: false, expired: null }
    const selected = this.cache.pop(sessionKey)
    return selected ? { consumed: true, selected, index: index - 1 } : { consumed: false, expired: null }
  }
}
