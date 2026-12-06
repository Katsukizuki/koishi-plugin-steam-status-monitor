/** Host-independent contracts used by the application command handlers. */
import type { Config } from '../../config.js'
import type { Logger } from '../../infrastructure/logging/logger.js'
import type { RenderResources } from '../../infrastructure/render/resources.js'
import type { SteamClient } from '../../infrastructure/steam/client.js'
import type { ItadGame } from '../../infrastructure/itad/client.js'
import type { FontPackService } from '../../infrastructure/fonts/packService.js'
import type { NotifyTarget } from '../../domain/notifyTarget.js'
import type { Clock } from '../ports/clock.js'
import type { MonitorState } from '../state/monitorState.js'
import type { MonitorAdminService } from '../monitoring/monitorAdminService.js'
import type { MonitorControlService } from '../monitoring/monitorControlService.js'
import type { SessionService } from '../monitoring/sessionService.js'
import type { PersistenceCoordinator } from '../persistence/persistenceCoordinator.js'
import type { PlayerStatusViewService, PlayerRow } from '../views/playerStatusView.js'
import type { RankViewService } from '../views/rankView.js'
import type { PriceCard, PriceQueryService } from '../price/priceQueryService.js'
import type { PriceCandidateQuery, PriceCandidateCache } from '../price/candidates.js'
import type { OwnedGamesService } from '../ownedGames/ownedGamesService.js'
import type { RuntimeSettingsService } from '../configuration/runtimeSettings.js'
import type { GameBlacklistStore } from './gameBlacklist.js'
import type { AchievementBlacklistCommandDeps } from './achievementBlacklist.js'

export interface CommandContext {
  /** Current group/channel id. Hosts may use the literal `default` for private chat. */
  groupId: string
  /** Stable conversation key for price candidates; defaults to groupId + senderId. */
  sessionKey?: string
  senderId?: string
  senderPlatform?: string
  senderName?: string
  senderAvatarUrl?: string | null
  /** Mention already extracted by the host, if it can provide one. */
  mentionedUserId?: string | null
  notifyTarget?: NotifyTarget | null
  /** Original argument tail, useful for commands with variadic/free-form input. */
  rawArgs?: string
  /** Set by the host only after it has intercepted a numeric candidate reply. */
  candidateSelection?: boolean
  /** Streaming status callback for long-running commands such as font downloads. */
  onProgress?: (text: string) => void | Promise<void>
  /** Injectable randomness for deterministic render tests. */
  random?: () => number
}

export interface CommandRuntime {
  state: MonitorState
  admin: Pick<
    MonitorAdminService,
    | 'addPlayers'
    | 'removePlayer'
    | 'addPushRoute'
    | 'removePushRoute'
    | 'removeGroup'
    | 'clearAllIds'
  >
  control: Pick<MonitorControlService, 'start' | 'stop' | 'setAchievement'>
  sessions: Pick<SessionService, 'load'>
  persistence: Pick<
    PersistenceCoordinator,
    'saveSwitches' | 'saveNotifyTargets' | 'savePersistentData' | 'saveSettings'
  >
}

export interface CommandViews {
  playerStatus: Pick<
    PlayerStatusViewService,
    'steamIdsForGroup' | 'primaryGroupOf' | 'buildRow' | 'buildGroupRows' | 'buildAllRows'
  >
  rank: Pick<RankViewService, 'renderAggregated' | 'configurePush' | 'pushDaily'>
}

export type CommandSteam = Pick<
  SteamClient,
  | 'resolveSteamInput'
  | 'fetchPlayerStatus'
  | 'fetchPlayerStatusesBatch'
  | 'fetchPlayerSummary'
  | 'fetchOwnedGames'
  | 'getChineseGameName'
  | 'getGameNames'
  | 'getGameOnlineCount'
>

export interface CommandMedia {
  getAvatarPath(steamid: string, avatarUrl: string | null): Promise<string | null>
  resolveAvatarFrame(steamid: string): Promise<string | null>
  getCoverPath(gameid: string, gameName: string, options?: { appid?: unknown }): Promise<string | null>
  getHorizontalCoverPath(gameid: string, options?: { appid?: unknown }): Promise<string | null>
}

export interface CommandAchievements {
  /** Present when the host injects the achievement tracker/runtime composite. */
  forget?(filter?: { groupId?: string; steamId?: string }): void
  cancelTasks?(filter?: { groupId?: string; steamId?: string }): number
  getPlayerAchievements(
    groupId: string,
    steamid: string,
    appid: number,
    gameName?: string,
  ): Promise<Set<string> | null>
  getAchievementDetails(
    groupId: string,
    appid: number,
    lang?: string,
    apiKey?: string,
    steamid?: string,
  ): Promise<Record<string, import('../achievements/achievementService.js').AchievementDetail>>
}

export type CommandOwnedGames = Pick<
  OwnedGamesService,
  'players' | 'syncGroupWithReport' | 'listForSender' | 'clearAndFlush'
>

export type CommandFontPack = Pick<FontPackService, 'formatStatusText' | 'clean' | 'downloadNow'>
export type CommandPriceQuery = Pick<PriceQueryService, 'resolveGames' | 'buildCard' | 'buildStoreCard'>
export type CommandRuntimeSettings = Pick<RuntimeSettingsService, 'settings' | 'formatConfig' | 'applyHotUpdate'>

export interface CommandDeps {
  runtime: CommandRuntime
  views: CommandViews
  price: CommandPriceQuery
  priceCandidates: PriceCandidateCache
  steam: CommandSteam
  resources: RenderResources
  media: CommandMedia
  clock: Clock
  logger: Logger
  settings: CommandRuntimeSettings
  fonts?: CommandFontPack
  achievements?: CommandAchievements
  achievementBlacklist?: AchievementBlacklistCommandDeps
  ownedGames?: CommandOwnedGames
  /** Used by BL when no dedicated store adapter is supplied. */
  gameFilterStore?: GameBlacklistStore
  hasApiKey?: () => boolean
  /** Called after enabling owned-game notifications through `/steam set`. */
  startOwnedLoop?: () => void | Promise<void>
  superpowerOf?: (steamid: string) => string | null
  clearGameNameCache?: () => void
  version?: string | null
}

export type CommandMessageElement =
  | { type: 'text'; text: string }
  | { type: 'image'; data: Buffer; mimeType?: string }
  | { type: 'image_url'; url: string }

export type CommandResult =
  | { kind: 'text'; text: string }
  | { kind: 'image'; data: Buffer; mimeType?: string }
  | { kind: 'elements'; elements: readonly CommandMessageElement[] }
  | {
      kind: 'price_candidates'
      text: string
      sessionKey: string
      queryId: string
      expiresAt: number
      candidates: readonly PriceCandidateInfo[]
      /** Full cached query, so the host can pass the chosen game back without re-searching. */
      query: PriceCandidateQuery
    }

export interface PriceCandidateInfo {
  index: number
  title: string
  appid: string
  image: string
  game: ItadGame
}

export interface CommandInvocation {
  key: string
  args: Readonly<Record<string, unknown>>
  rawArgs: string
  context: CommandContext
}

export type CommandHandler = (deps: CommandDeps, invocation: CommandInvocation) => Promise<CommandResult>

export interface PriceCardLike extends PriceCard {}

export type PlayerRows = readonly PlayerRow[]
export type EffectiveConfig = Config
