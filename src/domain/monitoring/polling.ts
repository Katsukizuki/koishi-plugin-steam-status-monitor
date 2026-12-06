/**
 * 智能轮询档位。纯函数，只处理轮询策略。
 *
 * `fixedInterval > 0` 时所有玩家统一固定间隔；否则按状态取 6 档之一：
 * 游戏中 / 在线或离线 ≤12 分钟 / ≤180 分钟 / ≤1440 分钟 / ≤2880 分钟 / 更久或无 lastlogoff。
 */
import { pyInt, pyStr, pyTruthy } from '../pyCompat.js'

/** 各档位间隔（分钟），依次对应上面的 6 种状态。 */
export const DEFAULT_POLL_INTERVALS: readonly number[] = [1, 3, 5, 10, 20, 30]

export interface PollScheduleInput {
  readonly now: number
  readonly gameid: unknown
  readonly personastate: unknown
  readonly lastlogoff: unknown
  readonly fixedInterval: number
  readonly intervals?: readonly number[] | null
}

export interface PollSchedule {
  /** 距下一次轮询的秒数。 */
  readonly intervalSeconds: number
  /** 中文标签，用于日志与列表图。 */
  readonly label: string
}

export function calculatePollSchedule(input: PollScheduleInput): PollSchedule {
  let configured = input.intervals && input.intervals.length ? [...input.intervals] : [...DEFAULT_POLL_INTERVALS]
  if (configured.length !== 6) configured = [...DEFAULT_POLL_INTERVALS]

  const fixed = input.fixedInterval
  if (pyTruthy(fixed) && fixed > 0) {
    const label =
      fixed >= 60 ? `固定${Math.floor(fixed / 60)}分钟轮询` : `固定${pyStr(fixed)}秒轮询`
    return { intervalSeconds: fixed, label }
  }

  let level: number
  if (pyTruthy(input.gameid)) {
    level = 0
  } else if (pyTruthy(input.personastate) && (pyInt(input.personastate) ?? 0) > 0) {
    level = 1
  } else if (pyTruthy(input.lastlogoff)) {
    const minutesAgo = (input.now - (pyInt(input.lastlogoff) ?? 0)) / 60
    level = minutesAgo <= 12 ? 1 : minutesAgo <= 180 ? 2 : minutesAgo <= 1440 ? 3 : minutesAgo <= 2880 ? 4 : 5
  } else {
    level = 5
  }

  const minutes = configured[level]
  return { intervalSeconds: minutes * 60, label: `${pyStr(minutes)}分钟轮询` }
}

/**
 * 解析配置里的档位串（如 "1,3,5,10,20,30"），对应原实现的 parse_smart_poll_intervals。
 * 逗号分隔、忽略空白项；每一项都必须是整数字面量，否则抛错，由启动流程报告配置有误。
 */
export function parsePollIntervals(raw: unknown): number[] {
  if (typeof raw === 'string') {
    return raw
      .split(',')
      .filter((token) => token.trim() !== '')
      .map((token) => {
        const value = pyInt(token.trim())
        if (value === null) throw new Error(`轮询档位配置无效: ${raw}`)
        return value
      })
  }
  if (Array.isArray(raw)) return raw.map((item) => Number(item))
  return []
}
