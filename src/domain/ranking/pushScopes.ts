/**
 * 定时排行榜推送的目标范围。
 *
 * 普通按群模式下，数据范围就是目标群本身；只有管理员显式选择共享的全局排行时数据范围为 null。
 * 群号统一转成字符串，去重并保持配置顺序。
 */
export interface RankPushScope {
  /** 推送目标群。 */
  readonly target: string
  /** 数据来源群；全局排行时为 null。 */
  readonly data: string | null
}

export function buildRankPushScopes(
  groupIds: readonly (string | number | null | undefined)[] | null | undefined,
  useGlobalRank = false,
): RankPushScope[] {
  const scopes: RankPushScope[] = []
  const seen = new Set<string>()
  for (const raw of groupIds ?? []) {
    if (raw === null || raw === undefined) continue
    const groupId = String(raw).trim()
    if (!groupId || seen.has(groupId)) continue
    seen.add(groupId)
    scopes.push({ target: groupId, data: useGlobalRank ? null : groupId })
  }
  return scopes
}
