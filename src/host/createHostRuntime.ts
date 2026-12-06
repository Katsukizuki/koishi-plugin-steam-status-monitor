/** host/ 资源与客户端的组装入口；Cordis 类型变化只需调整这一薄层。 */
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { loadImage } from '@napi-rs/canvas'
import type { Context } from 'cordis'
import type { Database } from '@cordisjs/plugin-database'
import type { Config } from '../config.js'
import { systemClock } from '../application/ports/clock.js'
import type { Logger } from '../infrastructure/logging/logger.js'
import { SecretRedactor } from '../infrastructure/logging/redact.js'
import { createRedactingLogger } from '../infrastructure/logging/logger.js'
import { HttpClient } from '../infrastructure/http/client.js'
import { SteamClient } from '../infrastructure/steam/client.js'
import { SteamStoreClient } from '../infrastructure/steam/store.js'
import { ItadClient } from '../infrastructure/itad/client.js'
import { MediaCache } from '../infrastructure/assets/media.js'
import { FontResolver } from '../infrastructure/fonts/resolve.js'
import { FontPackService } from '../infrastructure/fonts/packService.js'
import { FontBook, createSurface } from '../infrastructure/render/canvas.js'
import { NotificationImageRenderer } from '../infrastructure/render/notificationImageRenderer.js'
import { renderOwnedGameWithMedia } from '../infrastructure/render/ownedGame.js'
import { renderOwnedGamesBatchWithMedia } from '../infrastructure/render/ownedGamesBatch.js'
import { MonitorRuntime } from '../application/runtime/monitorRuntime.js'
import { RuntimeSettingsService } from '../application/configuration/runtimeSettings.js'
import { SettingsOverrideService, type SettingsOverrideStore } from '../application/configuration/settingsOverride.js'
import { AchievementBlacklistStore } from '../application/achievements/blacklistStore.js'
import { AchievementService } from '../application/achievements/achievementService.js'
import { AchievementTracker } from '../application/achievements/achievementTracker.js'
import { OwnedGamesService } from '../application/ownedGames/ownedGamesService.js'
import { PriceQueryService } from '../application/price/priceQueryService.js'
import { PriceCandidateCache } from '../application/price/candidates.js'
import { PriceSelectionService } from '../application/price/priceSelection.js'
import { PlayerStatusViewService } from '../application/views/playerStatusView.js'
import { RankViewService } from '../application/views/rankView.js'
import { CordisMessenger } from './cordisMessenger.js'
import { registerMonitorModels } from './storage/registerModels.js'
import { MinatoMonitorStore } from './storage/minatoMonitorStore.js'
import { MinatoOwnedGamesStore } from './storage/minatoOwnedGamesStore.js'
import { MinatoAchievementBlacklistRepository } from './storage/minatoAchievementBlacklistRepository.js'

export interface CreateHostRuntimeOptions {
  ctx: Context
  config: Config
  version?: string | null
  clock?: typeof systemClock
}

export function createHostRuntime(options: CreateHostRuntimeOptions) {
  const { ctx, config } = options
  const clock = options.clock ?? systemClock
  const rawBasePath = ctx.get('basePath') ?? ctx.get('baseDir') ?? ctx.get('baseUrl') ?? process.cwd()
  const basePath = typeof rawBasePath === 'string' && rawBasePath.startsWith('file:')
    ? fileURLToPath(rawBasePath)
    : String(rawBasePath)
  const dataDir = join(basePath, 'data', 'steam-monitor')
  const imagesDir = fileURLToPath(new URL('../../assets/images/', import.meta.url))
  const redactor = new SecretRedactor()
  redactor.register(config.steamApiKey, config.sgdbApiKey, config.itadApiKey, config.proxyUrl)
  const logger = createRedactingLogger(ctx.logger as unknown as Logger, redactor)
  const transport = new HttpClient({
    proxyUrl: config.enableProxy ? config.proxyUrl : null,
    caFile: config.sslCaFile || null,
  })
  const steam = new SteamClient({
    transport, clock, logger, apiKey: config.steamApiKey,
    apiBaseUrl: config.steamApiBase, storeBaseUrl: config.steamStoreBase, retryTimes: config.retryTimes,
  })
  const storeClient = new SteamStoreClient({
    transport, clock, logger, apiBaseUrl: config.steamApiBase, storeBaseUrl: config.steamStoreBase,
  })
  const itad = new ItadClient({
    transport, logger, apiKey: config.itadApiKey, baseUrl: config.itadApiBase, storeBaseUrl: config.steamStoreBase,
  })
  const media = new MediaCache({
    dataDir, transport, clock, logger, imagesDir,
    steamApiBase: config.steamApiBase, steamStoreBase: config.steamStoreBase, sgdbApiBase: config.sgdbApiBase,
    avatarTtlSeconds: config.cacheAvatarHours * 3600,
    avatarFrameTtlSeconds: config.cacheAvatarFrameHours * 3600,
    coverVerticalTtlSeconds: config.cacheCoverVerticalHours * 3600,
  })
  const fontResolver = new FontResolver({ logger })
  fontResolver.configure(dataDir, imagesDir.replace(/[/\\]images[/\\]?$/, 'fonts'))
  const fonts = new FontBook()
  const resources = {
    fonts,
    regularFontPath: fontResolver.resolveFontPath('NotoSansHans-Regular.otf'),
    boldFontPath: fontResolver.resolveFontPath('NotoSansHans-Medium.otf', { bold: true }),
    dataDir,
    imagesDir,
    logger,
    imageDownloader: async (url: string) => {
      const response = await transport.request<Buffer>({ url, timeoutMs: 15_000, responseType: 'buffer' })
      const image = await loadImage(response.data)
      const surface = createSurface(image.width, image.height)
      surface.ctx.drawImage(image, 0, 0)
      return surface
    },
  }
  const fontPack = new FontPackService({
    dataDir, transport, clock, logger, resolver: fontResolver,
    enabled: config.fontDownloadEnabled, packUrl: config.fontPackUrl,
    proxy: config.enableProxy ? config.proxyUrl : null, timeoutSec: config.fontDownloadTimeoutSec,
  })
  const messenger = new CordisMessenger({ ctx, logger })
  const notificationRenderer = new NotificationImageRenderer({
    resources,
    media,
    steam: {
      getGameNames: async (gameid, fallback) => {
        const [zh, en] = await steam.getGameNames(gameid, fallback)
        return { zh, en }
      },
      getGameOnlineCount: (gameid) => steam.getGameOnlineCount(gameid),
    },
    version: options.version,
    compactCoverConcurrency: config.ownedGamesCompactCoverConcurrency,
  })
  const database = ctx.database as unknown as Database
  registerMonitorModels(database)
  const monitorStore = new MinatoMonitorStore(database)
  const blacklistRepository = new MinatoAchievementBlacklistRepository(database)
  const blacklist = new AchievementBlacklistStore({ repository: blacklistRepository, clock, logger })
  const achievementService = new AchievementService({
    transport, apiBaseUrl: config.steamApiBase || 'https://api.steampowered.com',
    apiKey: () => runtimeSettings.settings().steamApiKey, clock, logger, blacklist,
  })
  const settingsStore: SettingsOverrideStore = {
    load: async () => runtime.state.settingsOverlay,
    save: async (settings) => { await monitorStore.saveSettings(settings) },
  }
  const overrides = new SettingsOverrideService(settingsStore)
  const runtimeSettings = new RuntimeSettingsService({ base: () => config, overrides })
  let achievementTracker: AchievementTracker | null = null
  const priceQuery = new PriceQueryService({
    itad, store: storeClient, config: () => runtimeSettings.settings(), clock, logger,
  })
  const priceCandidates = new PriceCandidateCache(() => clock.nowSeconds())
  const priceSelection = new PriceSelectionService(priceCandidates)
  const ownedStore = new MinatoOwnedGamesStore(database)
  let ownedService: OwnedGamesService | null = null
  let ownedLoaded = false
  const ownedController = new AbortController()
  let ownedLoopPromise: Promise<void> | null = null
  const ownedCleanup = {
    forgetAndFlush: (steamId: string) => ownedService?.forgetAndFlush(steamId) ?? false,
    pruneOrphans: () => ownedService?.pruneOrphans() ?? [],
    clearAndFlush: () => ownedService?.clearAndFlush() ?? Promise.resolve(),
  }
  let rankView: RankViewService | null = null
  const runtime = new MonitorRuntime({
    config,
    clock,
    scheduler: {
      setTimeout: (callback, delay) => ctx.setTimeout(callback, delay),
      setInterval: (callback, delay) => ctx.setInterval(callback, delay),
    },
    logger,
    store: monitorStore,
    messenger,
    steam,
    renderImage: (item) => notificationRenderer.render(item),
    achievements: (state) => {
      achievementTracker = new AchievementTracker({
        state,
        service: achievementService,
        settings: () => runtimeSettings.settings(),
        clock,
        logger,
        messenger,
        resources,
      })
      return achievementTracker
    },
    ownedGames: ownedCleanup,
    settings: () => {
      const settings = runtimeSettings.settings()
      return {
        enableGameStartNotify: settings.enableGameStartNotify,
        enableGameEndNotify: settings.enableGameEndNotify,
        enableAchievementPoll: settings.enableAchievementPoll,
        enableNetworkFluctuationNotify: settings.enableNetworkFluctuationNotify,
        enableUserOnlineNotify: settings.enableUserOnlineNotify,
        enableUserOfflineNotify: settings.enableUserOfflineNotify,
        notifySendText: settings.notifySendText,
        notifySendImage: settings.notifySendImage,
        notifyQuietHours: settings.notifyQuietHours,
        gameFilterMode: settings.gameFilterMode,
        gameFilterIds: settings.gameFilterIds,
        fixedPollInterval: settings.fixedPollInterval,
        smartPollIntervals: settings.smartPollIntervals,
      }
    },
    initialize: async () => {
      await overrides.load()
      await blacklist.load(true)
      await achievementService.verifyBlacklistOnce()
    },
    onMinute: async (now) => {
      const settings = runtimeSettings.settings()
      if (now.getHours() === settings.rankPushHour && now.getMinutes() === settings.rankPushMinute) await rankView?.pushDaily()
    },
    stopOwnedGames: async () => {
      ownedController.abort()
      await ownedLoopPromise
      if (ownedLoaded) await ownedService?.store.flush()
    },
  })
  const displayName = (steamId: string, fallback: string): string => runtime.state.displayNameOf(steamId, fallback)
  const playerStatusView = new PlayerStatusViewService({ state: runtime.state, clock, steam, sessions: runtime.sessions, displayName })
  rankView = new RankViewService({
    state: runtime.state, ranking: runtime.ranking, clock, logger, persistence: runtime.persistence,
    steam, displayName, resources, messenger, media,
  })
  ownedService = new OwnedGamesService({
    state: runtime.state,
    settings: () => runtimeSettings.settings(),
    clock,
    logger,
    steam,
    store: ownedStore,
    sendNotification: (groupId, notifications) => runtime.pipeline.sendMergedNotification(groupId, notifications),
    priceQuery,
    version: options.version,
    renderers: {
      resources,
      media,
      renderOwned: (input) => renderOwnedGameWithMedia(input),
      renderBatch: (input) => renderOwnedGamesBatchWithMedia(input),
    },
  })
  let ownedLoopRunning = false
  const startOwnedLoop = (): void => {
    if (ownedLoopRunning || ownedController.signal.aborted || !runtimeSettings.settings().enableOwnedGamesNotify) return
    ownedLoopRunning = true
    ownedLoopPromise = ownedService!.runLoop(ownedController.signal).catch((error: unknown) => {
      if (!ownedController.signal.aborted) logger.error(`[游戏库] 独立循环异常退出: ${error}`)
    }).finally(() => {
      ownedLoopRunning = false
      ownedLoopPromise = null
    })
  }

  return {
    ctx, config, version: options.version ?? null, clock, logger, redactor, transport, steam, storeClient, itad, media, resources,
    fontResolver, fontPack, messenger, notificationRenderer, monitorStore, blacklist,
    achievementService, achievementTracker: achievementTracker!, overrides, runtimeSettings, priceQuery,
    priceCandidates, priceSelection, ownedStore, ownedService, runtime, playerStatusView, rankView, startOwnedLoop,
    async start() {
      await ownedStore.load()
      ownedLoaded = true
      await runtime.start()
      void fontPack.ensureReady()
      startOwnedLoop()
    },
    async stop() {
      await runtime.stop()
      await Promise.all([blacklist.whenIdle(), overrides.whenIdle()])
      await fontPack.close()
      await priceQuery.close()
      fonts.dispose()
      transport.destroy()
      redactor.clear()
    },
  }
}

export type HostRuntime = ReturnType<typeof createHostRuntime>
