/** 领域层共用的只读快照形态：键存在性与取值都以宽松方式处理，对应 Python 的 Mapping。 */
export type SnapshotLike = Readonly<Record<string, unknown>>

/**
 * Steam `GetPlayerSummaries/v2` 返回、经客户端整理后的玩家快照。
 * `gameid` 是 Steam 的原始值：在游戏时为 AppID 字符串，否则可能缺失、为空串或 "0"。
 */
export interface PlayerSnapshot {
  steamid?: string
  name?: string | null
  gameid?: string | number | null
  lastlogoff?: number | string | null
  gameextrainfo?: string | null
  personastate?: number | string | null
  avatarfull?: string | null
  avatar?: string | null
  [key: string]: unknown
}

/** 表示“没有在游戏”的 gameid 取值集合，对应原插件的 (None, "", "0")。 */
export function isEmptyGameId(value: unknown): boolean {
  return value === null || value === undefined || value === '' || value === 0 || value === '0'
}
