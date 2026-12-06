/**
 * 成就模块提供给监控管理的入口：停掉或丢弃某些成就轮询任务。
 *
 * 对应原实现里直接操作 achievement_poll_tasks / achievement_snapshots / achievement_fail_count 三个字典的地方
 * （停止群监控、删除玩家、删除群、清空名单）。键是 (群, SteamID, 游戏)，所以按群或按 SteamID 过滤。
 * 成就模块未启用时使用 noAchievements。
 */

export interface AchievementFilter {
  groupId?: string
  steamId?: string
}

export interface AchievementRuntime {
  /** 取消匹配的成就轮询任务；不带条件表示全部。返回取消的任务数。 */
  cancelTasks(filter?: AchievementFilter): number
  /** 丢弃匹配的轮询任务、成就快照与失败计数；不带条件表示全部。 */
  forget(filter?: AchievementFilter): void
}

export const noAchievements: AchievementRuntime = {
  cancelTasks: () => 0,
  forget: () => {},
}
