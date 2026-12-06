/**
 * 监控循环读取的那部分配置。
 *
 * 键名与 Config 一一对应；单独成类型是为了让应用层只依赖这几个开关，
 * 而不必认识整个配置（宿主层把 Config 折叠后传入，/steam set 的覆盖层在折叠前合并）。
 */
import type { Config as ConfigType } from '../../config.js'
import type { SessionSettings } from '../monitoring/sessionService.js'
import type { PresenceSettings } from '../monitoring/presenceTracker.js'

export interface MonitorSettings extends SessionSettings, PresenceSettings {
  fixedPollInterval: number
  smartPollIntervals: string
}

/** 从完整配置里取出监控循环用到的开关。 */
export function monitorSettingsOf(config: ConfigType): MonitorSettings {
  return {
    enableGameStartNotify: config.enableGameStartNotify,
    enableGameEndNotify: config.enableGameEndNotify,
    enableAchievementPoll: config.enableAchievementPoll,
    enableNetworkFluctuationNotify: config.enableNetworkFluctuationNotify,
    enableUserOnlineNotify: config.enableUserOnlineNotify,
    enableUserOfflineNotify: config.enableUserOfflineNotify,
    notifySendText: config.notifySendText,
    notifySendImage: config.notifySendImage,
    notifyQuietHours: config.notifyQuietHours,
    gameFilterMode: config.gameFilterMode,
    gameFilterIds: config.gameFilterIds,
    fixedPollInterval: config.fixedPollInterval,
    smartPollIntervals: config.smartPollIntervals,
  }
}
