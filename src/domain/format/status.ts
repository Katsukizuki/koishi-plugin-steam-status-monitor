/**
 * 监控日志行与时长的文本格式化，供轮询日志、通知文案与卡片复用。
 */
import { pyFixed, pyInt, pyTruthy } from '../pyCompat.js'
import { isEmptyGameId } from '../types.js'

const PERSONA_TEXT: Readonly<Record<number, string>> = { 1: '在线', 2: '忙碌', 3: '离开', 4: '打盹' }
const PERSONA_ICON: Readonly<Record<number, string>> = { 1: '🟡', 2: '🔴', 3: '🟣', 4: '🟣' }

export interface PlayerStatusInput {
  readonly name: string
  readonly gameName?: string | null
  readonly gameid: unknown
  readonly personastate?: unknown
  readonly lastlogoff?: unknown
  readonly now: number
  readonly pollLevel: string
}

/**
 * 将 Steam 玩家快照格式化为监控日志行。
 *
 * 与原实现的差别：原实现按 Python 真值判断 gameid，字符串 "0" 会被当成“正在玩”。
 * 这里与领域层保持一致，把 ""、"0"、0、null 都视为没有在游戏。
 */
export function formatPlayerStatus(input: PlayerStatusInput): string {
  const { name, pollLevel, now } = input
  if (!isEmptyGameId(input.gameid)) {
    const gameName = pyTruthy(input.gameName) ? String(input.gameName) : '未知游戏'
    return `🟢【${name}】正在玩 ${gameName}（${pollLevel}）`
  }

  const state = pyInt(pyTruthy(input.personastate) ? input.personastate : 0) ?? 0
  if (state > 0) {
    return `${PERSONA_ICON[state] ?? '🟡'}【${name}】${PERSONA_TEXT[state] ?? '在线'}（${pollLevel}）`
  }

  if (pyTruthy(input.lastlogoff)) {
    const hoursAgo = (now - (pyInt(input.lastlogoff) ?? 0)) / 3600
    return `⚪️【${name}】离线 上次在线 ${pyFixed(hoursAgo, 1)} 小时前（${pollLevel}）`
  }
  return `⚪️【${name}】离线（${pollLevel}）`
}

/** 格式化游戏持续时间：不足 60 分钟按分钟，否则按小时，均保留 1 位小数。 */
export function formatPlayDuration(durationMin: number): string {
  if (durationMin < 60) return `${pyFixed(durationMin, 1)}分钟`
  return `${pyFixed(durationMin / 60, 1)}小时`
}
