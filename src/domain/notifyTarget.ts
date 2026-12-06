/**
 * 主动推送的目标：群的四元组 (platform, selfId, channelId, guildId)。
 *
 * 原插件用 AstrBot 的会话字符串（`platform:GroupMessage:<session_id>`）标识投递目标；
 * 这里改成结构化的四元组，由指令层在该群第一次执行指令时从消息会话里学到。
 * 比较、去重、冷却都基于 targetKey()；ID 一律原样保存，不做大小写转换。
 */

export interface NotifyTarget {
  platform: string
  /** 收到指令的那个账号（机器人自身 ID）。 */
  selfId: string
  channelId: string
  /** 频道 / 服务器 ID；没有则为空。 */
  guildId: string | null
}

/** 保留字段：配置里 `group_steam_ids` 的占位群号。 */
const RESERVED_GROUP_IDS = new Set(['default'])
/** QQ 官方机器人的群标识是 OpenID：字母、数字、下划线、连字符。 */
const OPENID = /^[A-Za-z0-9_-]{8,128}$/

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 群号是否可用：纯数字，或官方机器人的 OpenID；空串与保留值不可用。 */
export function isValidGroupId(groupId: unknown): boolean {
  const value = (typeof groupId === 'string' ? groupId : String(groupId ?? '')).trim()
  if (!value || RESERVED_GROUP_IDS.has(value.toLowerCase())) return false
  if (/^\d+$/.test(value)) return true
  return OPENID.test(value)
}

/** 把宽松输入规整成目标；字段缺失时返回 null。 */
export function toNotifyTarget(value: unknown): NotifyTarget | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const platform = text(record.platform).trim()
  const selfId = text(record.selfId).trim()
  const channelId = text(record.channelId).trim()
  if (!platform || !selfId || !channelId) return null
  const guildId = text(record.guildId).trim()
  return { platform, selfId, channelId, guildId: guildId || null }
}

/** 目标能否收到群推送：四元组齐全，且群号有效。对应原实现的 is_sendable_group_session。 */
export function isSendableTarget(value: unknown): value is NotifyTarget {
  const target = toNotifyTarget(value)
  return target !== null && isValidGroupId(target.channelId)
}

/** 去重、冷却与字典键使用的规范串。 */
export function targetKey(target: NotifyTarget): string {
  return `${target.platform}\u0000${target.selfId}\u0000${target.channelId}\u0000${target.guildId ?? ''}`
}

export function sameTarget(a: NotifyTarget | null | undefined, b: NotifyTarget | null | undefined): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return false
  return targetKey(a) === targetKey(b)
}
