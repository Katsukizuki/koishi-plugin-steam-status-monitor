/** Reusable host-independent rendering adapters for command handlers. */
import type { AchievementDetail } from '../achievements/achievementService.js'
import type { PriceCard } from '../price/priceQueryService.js'
import type { PlayerRow } from '../views/playerStatusView.js'
import { fetchAchievementIcon, renderAchievementCard } from '../../infrastructure/render/achievementCard.js'
import { renderGameEnd } from '../../infrastructure/render/gameEnd.js'
import { renderGameDetail } from '../../infrastructure/render/gameDetail.js'
import { renderGameStart } from '../../infrastructure/render/gameStart.js'
import { renderOwnedGameWithMedia } from '../../infrastructure/render/ownedGame.js'
import { loadOptionalImage } from '../../infrastructure/render/rank.js'
import { renderSteamListImage, type SteamListUser } from '../../infrastructure/render/steamList.js'
import type { CommandContext, CommandDeps } from './commandTypes.js'

export async function renderPlayerList(
  deps: CommandDeps,
  rows: readonly PlayerRow[],
  context: CommandContext,
): Promise<Buffer> {
  const steamStyle = Boolean(deps.settings.settings().enableSteamStyle)
  const users: SteamListUser[] = await Promise.all(rows.map(async (row) => {
    const [avatarPath, framePath, coverPath] = await Promise.all([
      deps.media.getAvatarPath(row.sid, row.avatarUrl || null).catch(() => null),
      deps.media.resolveAvatarFrame(row.sid).catch(() => null),
      !steamStyle && row.gameid
        ? deps.media.getCoverPath(row.gameid, row.game || '', { appid: row.gameid }).catch(() => null)
        : Promise.resolve(null),
    ])
    const [avatar, avatarFrame, cover] = await Promise.all([
      loadOptionalImage(avatarPath),
      loadOptionalImage(framePath),
      loadOptionalImage(coverPath),
    ])
    return { ...row, avatar, avatarFrame, cover }
  }))
  const parentAvatar = context.senderAvatarUrl && deps.resources.imageDownloader
    ? await deps.resources.imageDownloader(context.senderAvatarUrl).catch(() => null)
    : null
  return renderSteamListImage({
    users,
    resources: deps.resources,
    steamStyle,
    parentName: context.senderName || 'Steam 状态监控',
    parentSub: `监控中 · ${rows.length} 位玩家`,
    parentAvatar,
  })
}

export function renderPriceCard(deps: CommandDeps, card: PriceCard): Promise<Buffer> {
  return renderGameDetail({
    game: card.cardData,
    itadSummary: card.summary,
    regionPrices: card.regionPrices,
    currentPrice: card.currentPrice as unknown as Record<string, unknown>,
    historyLow: card.historyLow as unknown as Record<string, unknown>,
    resources: deps.resources,
  })
}

export interface StartCardInput {
  playerName: string
  steamid: string
  avatarUrl: string | null
  gameid: string
  gameName: string
  superpower?: string | null
}

export async function renderStartCard(deps: CommandDeps, input: StartCardInput): Promise<Buffer> {
  const [avatarPath, framePath, coverPath, horizontalCoverPath, onlineCount] = await Promise.all([
    deps.media.getAvatarPath(input.steamid, input.avatarUrl).catch(() => null),
    deps.media.resolveAvatarFrame(input.steamid).catch(() => null),
    deps.media.getCoverPath(input.gameid, input.gameName, { appid: input.gameid }).catch(() => null),
    deps.media.getHorizontalCoverPath(input.gameid, { appid: input.gameid }).catch(() => null),
    deps.steam.getGameOnlineCount(input.gameid).catch(() => null),
  ])
  return renderGameStart({
    playerName: input.playerName,
    avatarPath,
    avatarFramePath: framePath,
    gameName: input.gameName,
    coverPath,
    horizontalCoverPath,
    onlineCount,
    superpower: input.superpower ?? deps.superpowerOf?.(input.steamid) ?? null,
    gameId: input.gameid,
    version: deps.version,
    resources: deps.resources,
  })
}

export interface EndCardInput {
  playerName: string
  steamid: string
  avatarUrl: string | null
  gameid: string
  gameName: string
  endTimeStr: string
  tipText: string
  durationHours: number
}

export async function renderEndCard(deps: CommandDeps, input: EndCardInput): Promise<Buffer> {
  const [avatarPath, framePath, coverPath, horizontalCoverPath] = await Promise.all([
    deps.media.getAvatarPath(input.steamid, input.avatarUrl).catch(() => null),
    deps.media.resolveAvatarFrame(input.steamid).catch(() => null),
    deps.media.getCoverPath(input.gameid, input.gameName, { appid: input.gameid }).catch(() => null),
    deps.media.getHorizontalCoverPath(input.gameid, { appid: input.gameid }).catch(() => null),
  ])
  return renderGameEnd({
    playerName: input.playerName,
    avatarPath,
    avatarFramePath: framePath,
    gameName: input.gameName,
    coverPath,
    horizontalCoverPath,
    endTimeStr: input.endTimeStr,
    tipText: input.tipText,
    durationHours: input.durationHours,
    resources: deps.resources,
  })
}

export interface OwnedCardInput {
  playerName: string
  steamid: string
  avatarUrl: string | null
  appid: string
  gameName: string
  cardData: Record<string, unknown> | null
  ownedCount: number
  addedAt: number
}

export function renderOwnedCard(deps: CommandDeps, input: OwnedCardInput): Promise<Buffer> {
  return renderOwnedGameWithMedia({
    playerName: input.playerName,
    gameName: input.gameName,
    steamid: input.steamid,
    avatarUrl: input.avatarUrl,
    appid: input.appid,
    cardData: input.cardData,
    ownedCount: input.ownedCount,
    addedAt: input.addedAt,
    version: deps.version,
    resources: deps.resources,
    media: deps.media,
  })
}

export async function renderAchievement(
  deps: CommandDeps,
  details: Record<string, AchievementDetail>,
  selected: readonly string[],
  unlocked: ReadonlySet<string>,
  playerName: string,
): Promise<Buffer> {
  const renderDetails: Record<string, AchievementDetail> = {}
  const icons = new Map<string, Awaited<ReturnType<typeof fetchAchievementIcon>>>()
  await Promise.all(selected.map(async (apiName) => {
    const detail = details[apiName]
    if (!detail) return
    renderDetails[apiName] = {
      ...detail,
      icon_gray: detail.iconGray,
      game_name: detail.gameName,
    }
    icons.set(apiName, await fetchAchievementIcon(renderDetails[apiName]!, deps.resources))
  }))
  return renderAchievementCard({
    achievementDetails: renderDetails,
    newAchievements: selected,
    unlockedSet: unlocked,
    playerName,
    icons,
    resources: deps.resources,
    now: deps.clock.nowDate(),
  })
}
