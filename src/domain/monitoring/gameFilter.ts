/**
 * 游戏黑白名单过滤。
 *
 * 模式串沿用原插件的中文取值，它同时是用户在配置和 `/steam BL` 里输入的字面量。
 * 名单匹配按去前导零后的 AppID 字符串比较；uint32 范围校验只在 normalizeAppid 里做。
 */
import { pyIsAsciiDigit, pyStr, pyStrOrEmpty, pyTruthy } from '../pyCompat.js'

export const FILTER_MODE_ALL = '全部游戏'
export const FILTER_MODE_WHITELIST = '白名单'
export const FILTER_MODE_BLACKLIST = '黑名单'

/** Steam AppID 为 uint32。 */
export const APPID_MAX = 4294967295

/** 分隔符：英文逗号、全角逗号、任意空白。 */
const TOKEN_SEP = /[,，\s]+/

function stripLeadingZeros(token: unknown): string {
  const text = pyStrOrEmpty(token).trim()
  if (pyIsAsciiDigit(text)) return text.replace(/^0+/, '') || '0'
  return text
}

/** 宽松读取：只做分隔符拆分、去重、去前导零，不丢弃历史遗留 token。 */
function readIds(raw: unknown): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const token of pyStrOrEmpty(raw).split(TOKEN_SEP)) {
    const trimmed = token.trim()
    if (!trimmed) continue
    const key = stripLeadingZeros(trimmed)
    if (seen.has(key)) continue
    seen.add(key)
    ids.push(key)
  }
  return ids
}

/** 单个 token → 规范 AppID；非法返回 null。 */
export function normalizeAppid(token: unknown): string | null {
  const text = pyStrOrEmpty(token).trim()
  if (!text || !pyIsAsciiDigit(text)) return null
  const normalized = text.replace(/^0+/, '')
  if (!normalized) return null
  if (normalized.length > 10 || Number(normalized) > APPID_MAX) return null
  return normalized
}

export interface ParsedAppids {
  /** 合法且去重的 AppID。 */
  valid: string[]
  /** 非法的原始 token（去重，按出现顺序）。 */
  invalid: string[]
}

/** 按逗号/全角逗号/空白拆分，返回合法与非法两部分。 */
export function parseAppids(raw: unknown): ParsedAppids {
  const valid: string[] = []
  const invalid: string[] = []
  const seen = new Set<string>()
  for (const token of pyStrOrEmpty(raw).trim().split(TOKEN_SEP)) {
    const trimmed = token.trim()
    if (!trimmed) continue
    const appid = normalizeAppid(trimmed)
    if (appid === null) {
      if (!invalid.includes(trimmed)) invalid.push(trimmed)
      continue
    }
    if (seen.has(appid)) continue
    seen.add(appid)
    valid.push(appid)
  }
  return { valid, invalid }
}

export function formatAppids(appids: readonly unknown[] | null | undefined): string {
  const parts: string[] = []
  for (const item of appids ?? []) {
    const text = pyStr(item).trim()
    if (text) parts.push(text)
  }
  return parts.join(',')
}

/** 返回新的列表字符串与实际新增项。已存在项不会重复追加。 */
export function addAppids(
  current: unknown,
  appids: readonly unknown[] | null | undefined,
): { merged: string; added: string[] } {
  const merged = readIds(current)
  const added: string[] = []
  for (const appid of appids ?? []) {
    const key = stripLeadingZeros(appid)
    if (key && !merged.includes(key)) {
      merged.push(key)
      added.push(key)
    }
  }
  return { merged: formatAppids(merged), added }
}

export interface RemoveAppidsResult {
  /** 新的列表字符串。 */
  left: string
  /** 实际删除的项。 */
  removed: string[]
  /** 请求删除但不在名单里的项。 */
  missing: string[]
}

export function removeAppids(
  current: unknown,
  appids: readonly unknown[] | null | undefined,
): RemoveAppidsResult {
  const wanted: string[] = []
  for (const appid of appids ?? []) {
    const key = stripLeadingZeros(appid)
    if (key && !wanted.includes(key)) wanted.push(key)
  }
  const currentIds = readIds(current)
  const removed = currentIds.filter((item) => wanted.includes(item))
  const kept = currentIds.filter((item) => !wanted.includes(item))
  const missing = wanted.filter((item) => !removed.includes(item))
  return { left: formatAppids(kept), removed, missing }
}

export interface GameFilterConfig {
  readonly gameFilterMode?: unknown
  readonly gameFilterIds?: unknown
}

/** 按黑白名单判断是否跳过该游戏的监控/播报。 */
export function shouldSkipGame(config: GameFilterConfig | null | undefined, gameid: unknown): boolean {
  if (!pyTruthy(gameid)) return false
  const mode = config?.gameFilterMode ?? FILTER_MODE_ALL
  if (mode === FILTER_MODE_ALL) return false
  const idsRaw = config?.gameFilterIds ?? ''
  if (!pyStr(pyTruthy(idsRaw) ? idsRaw : '').trim()) return false
  const filterIds = readIds(idsRaw)
  const target = stripLeadingZeros(gameid)
  if (mode === FILTER_MODE_WHITELIST) return !filterIds.includes(target)
  if (mode === FILTER_MODE_BLACKLIST) return filterIds.includes(target)
  return false
}
