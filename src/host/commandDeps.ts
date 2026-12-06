/** 把 HostRuntime 适配为 35 条命令执行层的窄依赖。 */
import { renderAchievementBlacklistImage } from '../infrastructure/render/achievementBlacklist.js'
import type { CommandDeps } from '../application/commands/commandTypes.js'
import type { HostRuntime } from './createHostRuntime.js'

export function createCommandDeps(host: HostRuntime): CommandDeps {
  return {
    runtime: {
      state: host.runtime.state,
      admin: host.runtime.admin,
      control: host.runtime.control,
      sessions: host.runtime.sessions,
      persistence: host.runtime.persistence,
    },
    views: { playerStatus: host.playerStatusView, rank: host.rankView },
    price: host.priceQuery,
    priceCandidates: host.priceCandidates,
    steam: host.steam,
    resources: host.resources,
    media: host.media,
    clock: host.clock,
    logger: host.logger,
    settings: host.runtimeSettings,
    fonts: host.fontPack,
    achievements: {
      getPlayerAchievements: (...args) => host.achievementService.getPlayerAchievements(...args),
      getAchievementDetails: (...args) => host.achievementService.getAchievementDetails(...args),
      forget: (...args) => host.achievementTracker.forget(...args),
      cancelTasks: (...args) => host.achievementTracker.cancelTasks(...args),
    },
    achievementBlacklist: {
      store: {
        listEntries: () => host.blacklist.items(),
        remove: (appids) => host.blacklist.remove(appids),
        clear: () => host.blacklist.clear(),
        updateNames: (mapping) => host.blacklist.updateNames(mapping),
      },
      fetchNames: async (appids) => {
        const names = new Map<string, string>()
        for (const appid of appids) {
          const [zh] = await host.steam.getGameNames(appid, host.blacklist.nameOf(appid))
          if (zh) names.set(appid, zh)
        }
        return names
      },
      purge: (appids) => host.achievementTracker.purge(appids),
      render: (entries) => renderAchievementBlacklistImage(
        entries.map(([appid, meta]) => [appid, {
          game_name: meta.game_name, added_at: meta.added_at, reason: meta.reason, source: meta.source,
        }]),
        '',
        host.resources,
      ),
    },
    ownedGames: host.ownedService,
    hasApiKey: () => Boolean(host.runtimeSettings.settings().steamApiKey),
    startOwnedLoop: host.startOwnedLoop,
    version: host.version,
  }
}
