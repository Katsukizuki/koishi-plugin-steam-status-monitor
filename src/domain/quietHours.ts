/**
 * 静默时段（免打扰）判定。
 *
 * 配置 `notifyQuietHours` 形如「起始小时,结束小时」，只接受整点：
 * - `0,8`  → 00:00–07:59 静默
 * - `23,8` → 23:00–次日 07:59 静默
 * - `0,0` / 两值相同 / 空值 → 关闭（不静默）
 * - 非整数、越界（非 0–23）、段数不为 2 → fail-open，按关闭处理
 *
 * 静默只影响「播报」，不影响轮询与状态/统计记录；命中时通知直接丢弃，不排队补推。
 * 时间基准为宿主本地时间。
 */
import { pyInt, pyStr, pyStrOrEmpty, pyTruthy } from './pyCompat.js'

export const DEFAULT_QUIET_HOURS = '0,0'

export type QuietWindow = readonly [start: number, end: number]

/** 把配置解析成 [start, end]；关闭或非法时返回 null。 */
export function parseQuietHours(raw: unknown): QuietWindow | null {
  if (raw === null || raw === undefined) return null
  let parts: readonly unknown[]
  if (Array.isArray(raw)) {
    parts = raw
  } else {
    // 容忍中文逗号、顿号、分号与空格，避免手输格式差异被误判为静默
    let text = pyStrOrEmpty(raw).trim()
    if (!text) return null
    for (const sep of ['，', '、', ';', '；', ' ']) text = text.split(sep).join(',')
    parts = text.split(',').filter((part) => part.trim())
  }
  if (parts.length !== 2) return null
  const start = pyInt(pyStr(parts[0]).trim())
  const end = pyInt(pyStr(parts[1]).trim())
  if (start === null || end === null) return null
  if (!(start >= 0 && start <= 23 && end >= 0 && end <= 23)) return null
  if (start === end) return null
  return [start, end]
}

/** `hour` 是否落在 `[start, end)`；支持跨午夜，起止相同时恒为 false。 */
export function hourInWindow(start: number, end: number, hour: number): boolean {
  if (start === end) return false
  if (start < end) return start <= hour && hour < end
  return hour >= start || hour < end
}

/** `notifyQuietHours` 的原始配置值当前是否处于静默时段；缺省或非法一律 false（fail-open）。 */
export function inQuietHours(rawConfig: unknown, now?: Date): boolean {
  const window = parseQuietHours(pyTruthy(rawConfig) ? rawConfig : DEFAULT_QUIET_HOURS)
  if (!window) return false
  const current = now ?? new Date()
  return hourInWindow(window[0], window[1], current.getHours())
}
