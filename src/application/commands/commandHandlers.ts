/**
 * Host-independent business execution for every command in COMMAND_CATALOG.
 *
 * The host only parses/registers commands, checks permissions, supplies session data and sends
 * the returned text/image elements. Price candidate replies are deliberately not intercepted here;
 * the host calls executePriceSelection after it has decided that a numeric message is a selection.
 */
import { rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pyStr } from '../../domain/pyCompat.js'
import { isValidGroupId } from '../../domain/notifyTarget.js'
import { ItadGame } from '../../infrastructure/itad/client.js'
import { formatError } from '../../infrastructure/logging/logger.js'
import { renderAchievementBlacklistImage } from '../../infrastructure/render/achievementBlacklist.js'
import { PriceQueryService } from '../price/priceQueryService.js'
import { formatAlllistText, sortRowsForImage } from '../views/playerStatusView.js'
import { parseRankPeriod } from '../views/rankView.js'
import { executeAchievementBlacklistCommand } from './achievementBlacklist.js'
import { COMMAND_CATALOG, parseCommand, usageFor, type CommandDefinition, type ParsedCommand } from './commandCatalog.js'
import { executeGameBlacklistCommand, type GameBlacklistStore } from './gameBlacklist.js'
import { parseMentionedUserId } from './mentions.js'
import {
  renderAchievement,
  renderEndCard,
  renderOwnedCard,
  renderPlayerList,
  renderPriceCard,
  renderStartCard,
} from './commandRenderers.js'
import type {
  CommandAchievements,
  CommandContext,
  CommandDeps,
  CommandHandler,
  CommandResult,
  PriceCandidateInfo,
} from './commandTypes.js'

const text = (value: string): CommandResult => ({ kind: 'text', text: value })
const image = (data: Buffer): CommandResult => ({ kind: 'image', data, mimeType: 'image/png' })
const argText = (args: Readonly<Record<string, unknown>>, key: string, fallback = ''): string => {
  const value = args[key]
  return value === undefined || value === null ? fallback : pyStr(value)
}
const argNumber = (args: Readonly<Record<string, unknown>>, key: string, fallback: number): number => {
  const value = Number(args[key])
  return Number.isFinite(value) ? value : fallback
}
const sessionKeyOf = (context: CommandContext): string =>
  context.sessionKey?.trim() || `${context.groupId}:${context.senderId || 'default'}`
const hasApiKey = (deps: CommandDeps): boolean =>
  deps.hasApiKey?.() ?? Boolean(deps.settings.settings().steamApiKey)
const bindingKeyOf = (context: CommandContext, value: unknown): string | null => {
  const raw = pyStr(value ?? '').trim()
  if (!raw) return null
  return context.senderPlatform ? `${context.senderPlatform}:${raw}` : raw
}

function formatClock(date: Date): string {
  const pad = (part: number): string => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatTimestamp(value: unknown): string {
  const seconds = Number(value)
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  return formatClock(new Date(seconds * 1000))
}

function gameFilterStore(deps: CommandDeps): GameBlacklistStore {
  if (deps.gameFilterStore) return deps.gameFilterStore
  return {
    read: () => {
      const settings = deps.settings.settings()
      return { gameFilterMode: settings.gameFilterMode, gameFilterIds: settings.gameFilterIds }
    },
    write: async (settings) => {
      await deps.settings.applyHotUpdate('gameFilterMode', pyStr(settings.gameFilterMode))
      await deps.settings.applyHotUpdate('gameFilterIds', pyStr(settings.gameFilterIds))
    },
  }
}

async function resolveSteamId(deps: CommandDeps, raw: string): Promise<string | null> {
  const resolved = await deps.steam.resolveSteamInput(raw)
  return resolved && /^\d{17}$/.test(resolved) ? resolved : null
}

function candidateInfo(games: readonly ItadGame[]): PriceCandidateInfo[] {
  return games.map((game, index) => ({
    index: index + 1,
    title: game.title || game.appid || game.id,
    appid: game.appid,
    image: game.image,
    game,
  }))
}

async function buildPriceResult(deps: CommandDeps, game: ItadGame, sessionKey: string): Promise<CommandResult> {
  let card
  try {
    card = await deps.price.buildCard(game)
  } catch (error) {
    deps.priceCandidates.pop(sessionKey)
    if (error instanceof Error && error.name === 'TimeoutError') return text('价格查询超时，请稍后重试。')
    deps.logger.error(`构建 Steam 价格卡失败: ${formatError(error)}`)
    return text('价格服务暂时不可用，请稍后重试。')
  }
  deps.priceCandidates.pop(sessionKey)
  try {
    return image(await renderPriceCard(deps, card))
  } catch (error) {
    deps.logger.error(`渲染 Steam 价格详情卡片失败: ${formatError(error)}`)
    return text(card.storeMessage
      ? `价格已获取，但卡片生成失败。\n${card.storeMessage}`
      : '价格已获取，但卡片生成失败，请稍后重试。')
  }
}

/** Execute a host-approved numeric selection against the current session's candidate cache. */
export async function executePriceSelection(
  deps: CommandDeps,
  context: CommandContext,
  selection: number | string,
): Promise<CommandResult> {
  const sessionKey = sessionKeyOf(context)
  const query = deps.priceCandidates.get(sessionKey)
  if (!query) {
    if (deps.priceCandidates.hasExpired(sessionKey)) {
      deps.priceCandidates.takeExpired(sessionKey)
      return text('候选已过期，请重新查询。')
    }
    return text('没有待选择的候选，请重新查询游戏名。')
  }
  const raw = pyStr(selection).trim()
  const index = /^[1-9]\d*$/.test(raw) ? Number(raw) : Number.NaN
  if (!Number.isSafeInteger(index) || index < 1 || index > query.games.length) {
    return text('候选序号无效，请重新回复序号。')
  }
  return buildPriceResult(deps, query.games[index - 1]!, sessionKey)
}

const steamOn: CommandHandler = async (deps, { context }) => {
  const result = await deps.runtime.control.start(context.groupId, context.notifyTarget ?? null)
  return text(result.message)
}

const steamAddId: CommandHandler = async (deps, { args, rawArgs, context }) => {
  if (!isValidGroupId(context.groupId)) return text('请在群聊中使用该命令，或到 WebUI 填写有效群号后再添加。')

  let steamInput = argText(args, 'steamid')
  let mentionText = argText(args, 'atUser')
  let nickname = argText(args, 'nickname')
  if (rawArgs.trim()) {
    const first = /\S+/.exec(rawArgs)
    if (first) {
      steamInput = first[0]
      const remainder = rawArgs.slice(first.index + first[0].length).trim()
      const mention = /(?:\[CQ:at[^\]]*\]|\[At:[^\]]*\]|@[^\s]+)/.exec(remainder)
      if (mention) {
        mentionText = mention[0]
        nickname = remainder.slice(mention.index + mention[0].length).trim()
      } else if (remainder) {
        nickname = remainder
      }
    }
  }
  const bindQq = bindingKeyOf(context, parseMentionedUserId(mentionText) || context.mentionedUserId)
  const raws = steamInput.split(/[,，]+/).map((item) => item.trim()).filter(Boolean)
  if (!raws.length) return text('请提供至少一个 SteamID、个人资料链接或好友码。')
  const resolved: string[] = []
  const invalid: string[] = []
  for (const raw of raws) {
    const sid = await resolveSteamId(deps, raw)
    if (sid) resolved.push(sid)
    else invalid.push(raw)
  }
  if (invalid.length) {
    return text(`以下输入无法解析为有效SteamID：${invalid.join(', ')}\n支持格式：17位SteamID64 / 个人资料链接 / 自定义ID链接 / 8位好友码`)
  }
  const steamIds = [...new Set(resolved)]
  const result = await deps.runtime.admin.addPlayers(context.groupId, steamIds, {
    bindQq,
    bindNickname: nickname || null,
    notifyTarget: context.notifyTarget ?? null,
  })
  return text(result.message)
}

const steamDelId: CommandHandler = async (deps, { args, context }) => {
  const groupId = argText(args, 'groupId').trim() || context.groupId
  const sid = await resolveSteamId(deps, argText(args, 'steamid'))
  if (!sid) return text('无法解析为有效SteamID，支持格式：17位SteamID64 / 个人资料链接 / 8位好友码')
  const result = await deps.runtime.admin.removePlayer(groupId, sid)
  if (!result.changed) return text(`该SteamID不存在于群 ${groupId} 的监控组或分发路由: ${sid}`)
  return text(result.message === 'removed push route'
    ? `已关闭群 ${groupId} 对 SteamID ${sid} 的分发路由`
    : `已删除 SteamID ${sid} 的主监控及全部路由分发`)
}

const steamBlacklist: CommandHandler = async (deps, { rawArgs, args }) =>
  text(await executeGameBlacklistCommand(gameFilterStore(deps), rawArgs || argText(args, 'arguments')))

const steamAchievementBlacklist: CommandHandler = async (deps, { rawArgs, args }) => {
  if (!deps.achievementBlacklist) return text('成就黑名单存储不可用。')
  return executeAchievementBlacklistCommand({
    ...deps.achievementBlacklist,
    render: deps.achievementBlacklist.render ?? ((entries) => renderAchievementBlacklistImage(entries, '', deps.resources)),
  }, rawArgs || argText(args, 'arguments'))
}

const steamGame: CommandHandler = async (deps, { args }) => {
  const appid = argText(args, 'appid')
  const card = await deps.price.buildStoreCard(appid)
  if (!card?.detail) return text(`未找到 Steam 游戏 AppID：${appid}，或 Steam 商店暂时无法访问。`)
  try {
    return image(await renderPriceCard(deps, card))
  } catch (error) {
    return text(`游戏详情获取成功，但卡片生成失败：${formatError(error)}`)
  }
}

const steamPrice: CommandHandler = async (deps, { args, context }) => {
  const query = argText(args, 'query').trim()
  if (!query) return text('用法：/steam price <游戏名或 Steam 链接>')
  const sessionKey = sessionKeyOf(context)
  if (context.candidateSelection && /^\d+$/.test(query)) return executePriceSelection(deps, context, query)
  const resolved = await deps.price.resolveGames(query)
  const games = [...(resolved.games || [])]
  if (!games.length) return text(PriceQueryService.searchMessage(resolved.status))
  if (games.length > 1) {
    const current = deps.priceCandidates.get(sessionKey)
    if (current) return text(`已有未完成的查询 #${current.queryId}，请先回复序号，或等待过期后重新查询。`)
    const saved = deps.priceCandidates.put(sessionKey, games)
    const candidates = candidateInfo(saved.games)
    const lines = [`找到多个匹配游戏，请回复序号（查询 #${saved.queryId}）：`]
    for (const candidate of candidates) lines.push(`${candidate.index}. ${candidate.title}`)
    return {
      kind: 'price_candidates',
      text: lines.join('\n'),
      sessionKey,
      queryId: saved.queryId,
      expiresAt: saved.expiresAt,
      candidates,
      query: saved,
    }
  }
  return buildPriceResult(deps, games[0]!, sessionKey)
}

const steamPx: CommandHandler = async (deps, { args, context }) => {
  const query = argText(args, 'query').trim()
  if (!query) return text('用法：/steam px <游戏名或 Steam 链接>')
  const resolved = await deps.price.resolveGames(query)
  const games = [...(resolved.games || [])]
  if (!games.length) return text(PriceQueryService.searchMessage(resolved.status))
  return buildPriceResult(deps, games[0]!, sessionKeyOf(context))
}

const steamList: CommandHandler = async (deps, { context }) => {
  if (!hasApiKey(deps)) return text('未配置 Steam API Key，请先在插件配置中填写 steam_api_key。')
  const ids = deps.views.playerStatus.steamIdsForGroup(context.groupId)
  if (!ids.combined.length) return text('本群未设置监控的 SteamID 列表，请先添加。')
  try {
    return image(await renderPlayerList(deps, await deps.views.playerStatus.buildGroupRows(context.groupId), context))
  } catch (error) {
    deps.logger.error(`玩家状态列表渲染失败: ${formatError(error)}`)
    return text('渲染图片失败')
  }
}

const steamConfig: CommandHandler = async (deps) => text(deps.settings.formatConfig())

const steamSet: CommandHandler = async (deps, { args }) => {
  const result = await deps.settings.applyHotUpdate(argText(args, 'key'), argText(args, 'value'))
  if (result.ok && result.key === 'enableOwnedGamesNotify' && Boolean(result.value)) {
    await deps.startOwnedLoop?.()
  }
  return text(result.message)
}

const steamReset: CommandHandler = async (deps) => {
  const { state, sessions, persistence } = deps.runtime
  state.groupLastStates.clear()
  state.groupLastQuitTimes.clear()
  state.groupRecentGames.clear()
  state.nextPollTime.clear()
  state.startupStaleGroups.clear()
  state.runningGroups.clear()
  state.groupMonitorEnabled.clear()
  state.groupAchievementEnabled.clear()
  state.notifyTargets.clear()
  sessions.load(null)
  state.pendingNotifications.clear()
  state.activeNotificationFlush.clear()
  state.sentNotificationEvents.clear()
  state.inflightNotificationEvents.clear()
  state.notificationCooldowns.clear()
  state.presenceOnlineSince.clear()
  state.presencePendingOffline.clear()
  state.presenceSettledOfflineAt.clear()
  deps.achievements?.cancelTasks?.()
  deps.achievements?.forget?.()
  await deps.ownedGames?.clearAndFlush()
  deps.clearGameNameCache?.()
  await persistence.saveSwitches()
  await persistence.saveNotifyTargets()
  await persistence.savePersistentData(true)
  return text('Steam状态监控插件已重置，所有状态已清空。')
}

const steamRank: CommandHandler = async (deps, { args, context }) => {
  const period = parseRankPeriod(argText(args, 'period'))
  try {
    const data = await deps.views.rank.renderAggregated({ days: period.days, periodLabel: period.label, groupId: context.groupId })
    return data ? image(data) : text(`暂无${period.label}游玩记录，玩家游戏结束后才会有数据。`)
  } catch (error) {
    return text(`排行榜生成失败: ${formatError(error)}`)
  }
}

const steamAllRank: CommandHandler = async (deps, { args }) => {
  const period = parseRankPeriod(argText(args, 'period'))
  try {
    const data = await deps.views.rank.renderAggregated({ days: period.days, periodLabel: period.label, groupId: null })
    return data ? image(data) : text(`暂无${period.label}游玩记录，玩家游戏结束后才会有数据。`)
  } catch (error) {
    return text(`排行榜生成失败: ${formatError(error)}`)
  }
}

const steamRankOn: CommandHandler = async (deps, { args, context }) => {
  const result = await deps.views.rank.configurePush(argText(args, 'param'), context.groupId)
  if (result.shouldPush) {
    try {
      await deps.views.rank.pushDaily()
    } catch (error) {
      return text(`${result.message}\n昨日排行榜推送失败：${formatError(error)}`)
    }
  }
  return text(result.message)
}

const steamHelp: CommandHandler = async () => {
  const lines = ['Steam状态监控插件指令：']
  for (const definition of COMMAND_CATALOG) {
    lines.push(`${usageFor(definition)} - ${definition.description}${definition.permission === 'admin' ? '（管理员）' : ''}`)
  }
  return text(lines.join('\n'))
}

const OPENBOX_FIELDS: Readonly<Record<string, string>> = {
  steamid: 'SteamID64', communityvisibilitystate: '资料可见性', profilestate: '资料状态',
  personaname: '昵称', profileurl: '个人主页', avatar: '头像(小)', avatarmedium: '头像(中)',
  avatarfull: '头像(大)', avatarhash: '头像Hash', personastate: '在线状态', realname: '真实姓名',
  primaryclanid: '主群组ID', timecreated: '账号创建时间', personastateflags: '在线状态Flags',
  gameextrainfo: '正在玩的游戏', gameid: '游戏AppID', loccountrycode: '国家/地区',
  locstatecode: '州/省代码', loccityid: '城市ID', lastlogoff: '上次离线时间', commentpermission: '留言权限',
}
const PERSONA_STATES: Readonly<Record<number, string>> = {
  0: '离线', 1: '在线', 2: '忙碌', 3: '离开', 4: '打盹', 5: '想交易', 6: '想玩游戏',
}

const steamOpenbox: CommandHandler = async (deps, { args }) => {
  if (!hasApiKey(deps)) return text('未配置 Steam API Key，请先在插件配置中填写 steam_api_key。')
  const sid = await resolveSteamId(deps, argText(args, 'steamid'))
  if (!sid) return text('无法解析为有效SteamID，支持格式：17位SteamID64 / 个人资料链接 / 自定义ID链接 / 8位好友码')
  try {
    const player = await deps.steam.fetchPlayerSummary(sid)
    if (!player) return text('未查到该SteamID的信息')
    const lines: string[] = []
    for (const [key, value] of Object.entries(player)) {
      const display = key === 'personastate'
        ? PERSONA_STATES[Number(value)] ?? `未知(${pyStr(value)})`
        : pyStr(value ?? '')
      lines.push(`${OPENBOX_FIELDS[key] ?? key}: ${display}`)
    }
    const avatar = pyStr(player.avatarfull || '')
    return avatar
      ? { kind: 'elements', elements: [{ type: 'text', text: lines.join('\n') }, { type: 'image_url', url: avatar }] }
      : text(lines.join('\n'))
  } catch (error) {
    return text(`Steam API 请求失败: ${formatError(error)}`)
  }
}

async function who(deps: CommandDeps, args: Readonly<Record<string, unknown>>, context: CommandContext): Promise<CommandResult> {
  const qq = bindingKeyOf(context, parseMentionedUserId(argText(args, 'qq')) || context.mentionedUserId) ?? context.senderId
  if (!qq) return text('请 @用户 或提供 QQ 号 / 官方机器人用户 OpenID。')
  const binding = deps.runtime.state.bindings.get(qq)
  if (!binding) return text(`QQ ${qq} 未绑定任何SteamID，请先使用 /steam addid SteamID @${qq}`)
  const sid = pyStr(binding.sid || '')
  if (!sid) return text(`QQ ${qq} 的绑定数据异常`)
  const status = await deps.steam.fetchPlayerStatus(sid)
  if (!status) return text(`无法获取 ${sid} 的Steam状态`)
  const primary = deps.views.playerStatus.primaryGroupOf(sid, context.groupId)
  const row = await deps.views.playerStatus.buildRow(sid, status, { groupId: primary })
  try {
    return image(await renderPlayerList(deps, [row], context))
  } catch (error) {
    deps.logger.error(`玩家状态渲染失败: ${formatError(error)}`)
    return text(`${row.name}：${row.status}${row.game ? `，正在玩 ${row.game}` : ''}`)
  }
}

const steamWho: CommandHandler = async (deps, { args, context }) => who(deps, args, context)
const zaiGanMa: CommandHandler = async (deps, { args, context }) => who(deps, args, context)

const steamOff: CommandHandler = async (deps, { context }) => text((await deps.runtime.control.stop(context.groupId)).message)
const steamAchievementOn: CommandHandler = async (deps, { context }) =>
  text((await deps.runtime.control.setAchievement(context.groupId, true)).message)
const steamAchievementOff: CommandHandler = async (deps, { context }) =>
  text((await deps.runtime.control.setAchievement(context.groupId, false)).message)

function achievementText(details: Record<string, import('../achievements/achievementService.js').AchievementDetail>, selected: readonly string[], playerName: string): string {
  const lines = [`${playerName} 解锁新成就`]
  for (const apiName of selected) {
    const detail = details[apiName]
    lines.push(detail ? `· ${detail.name || apiName}：${detail.description || ''}` : `· ${apiName}`)
  }
  return lines.join('\n')
}

const steamTestAchievementRender: CommandHandler = async (deps, { args, context }) => {
  if (!deps.achievements) return text('成就服务未初始化。')
  const steamid = argText(args, 'steamid')
  const gameid = argNumber(args, 'gameid', 0)
  const requested = Math.max(1, Math.trunc(argNumber(args, 'count', 3)))
  const gameName = await deps.steam.getChineseGameName(gameid)
  const unlocked = await deps.achievements.getPlayerAchievements(context.groupId, steamid, gameid, gameName)
  if (!unlocked || !unlocked.size) return text('未获取到任何成就，可能为隐私或无成就。')
  const details = await deps.achievements.getAchievementDetails(context.groupId, gameid, 'schinese', deps.settings.settings().steamApiKey, steamid)
  const all = [...unlocked]
  const count = Math.max(1, Math.min(requested, all.length))
  const selected: string[] = []
  const random = context.random ?? Math.random
  while (selected.length < count) selected.push(all.splice(Math.floor(random() * all.length), 1)[0]!)
  try {
    return image(await renderAchievement(deps, details, selected, unlocked, steamid))
  } catch (error) {
    deps.logger.error(`成就图片渲染失败: ${formatError(error)}`)
    return text(achievementText(details, selected, steamid))
  }
}

const steamTestGameStartRender: CommandHandler = async (deps, { args }) => {
  const steamid = argText(args, 'steamid')
  const gameid = argText(args, 'gameid')
  try {
    const status = await deps.steam.fetchPlayerStatus(steamid)
    const playerName = deps.runtime.state.displayNameOf(steamid, status?.name || steamid)
    const avatarUrl = status?.avatarfull || status?.avatar || null
    const [gameName] = await deps.steam.getGameNames(gameid)
    return image(await renderStartCard(deps, { playerName, steamid, avatarUrl, gameid, gameName }))
  } catch (error) {
    return text(`渲染异常: ${formatError(error)}`)
  }
}

function defaultEndTip(durationMinutes: number): string {
  if (durationMinutes < 5) return '风扇都没转热，主人就结束了？'
  if (durationMinutes < 10) return '杂鱼杂鱼~主人你就这水平？'
  if (durationMinutes < 30) return '热身一下就结束了？'
  if (durationMinutes < 60) return '歇会儿再来，别太累了喵！'
  if (durationMinutes < 120) return '沉浸在游戏世界，时间过得飞快喵！'
  if (durationMinutes < 300) return '肝到手软了喵！主人不如陪陪咱~'
  if (durationMinutes < 600) return '你吃饭了吗？还是说你已经忘了吃饭这件事？'
  if (durationMinutes < 1200) return '家里电费都要被你玩光了喵！'
  if (durationMinutes < 1800) return '咱都要给你颁发“不眠猫”勋章了！'
  if (durationMinutes < 2400) return '主人你还活着喵？你是不是忘了关电脑呀~'
  return "你已经和椅子合为一体，成为传说中的‘椅子精’了喵！"
}

const steamTestGameEndRender: CommandHandler = async (deps, { args }) => {
  const steamid = argText(args, 'steamid')
  const gameid = argText(args, 'gameid')
  const durationMin = Math.max(0, argNumber(args, 'durationMin', 120))
  const endTime = argText(args, 'endTime').trim() || formatClock(deps.clock.nowDate())
  const tipText = argText(args, 'tipText').trim() || defaultEndTip(durationMin)
  try {
    const status = await deps.steam.fetchPlayerStatus(steamid)
    const playerName = deps.runtime.state.displayNameOf(steamid, status?.name || steamid)
    const avatarUrl = status?.avatarfull || status?.avatar || null
    const [gameName] = await deps.steam.getGameNames(gameid)
    const data = await renderEndCard(deps, {
      playerName, steamid, avatarUrl, gameid, gameName, endTimeStr: endTime, tipText,
      durationHours: durationMin / 60,
    })
    return {
      kind: 'elements',
      elements: [
        { type: 'text', text: `${playerName} 不玩 ${gameName} 了\n游玩时间 ${(durationMin / 60).toFixed(1)}小时` },
        { type: 'image', data, mimeType: 'image/png' },
      ],
    }
  } catch (error) {
    return text(`渲染异常: ${formatError(error)}`)
  }
}

const steamTestOwnedRender: CommandHandler = async (deps, { args }) => {
  const steamid = argText(args, 'steamid')
  const appid = argText(args, 'appid')
  const plain = argText(args, 'mode').trim().toLowerCase() === 'plain'
  try {
    const status = await deps.steam.fetchPlayerStatus(steamid)
    const playerName = deps.runtime.state.displayNameOf(steamid, status?.name || steamid)
    const avatarUrl = status?.avatarfull || status?.avatar || null
    let ownedCount = deps.ownedGames?.players.get(steamid)?.ids.length ?? 0
    if (!ownedCount) ownedCount = (await deps.steam.fetchOwnedGames(steamid)).length
    const gameName = await deps.steam.getChineseGameName(appid)
    let cardData: Record<string, unknown> | null = null
    if (!plain) {
      try {
        cardData = (await deps.price.buildCard(new ItadGame('', '', '', '', '', appid), { includeItad: false, includeReviews: true })).cardData
      } catch (error) {
        deps.logger.warn(`测试新入库渲染时获取商店数据失败，将降级: ${formatError(error)}`)
      }
    }
    return image(await renderOwnedCard(deps, {
      playerName, steamid, avatarUrl, appid, gameName, cardData, ownedCount, addedAt: deps.clock.nowSeconds(),
    }))
  } catch (error) {
    return text(`渲染异常: ${formatError(error)}`)
  }
}

const steamFonts: CommandHandler = async (deps, { args, context }) => {
  if (!deps.fonts) return text('字体服务未初始化。')
  const action = argText(args, 'param').trim().toLowerCase()
  if (!action || action === 'status') return text(deps.fonts.formatStatusText())
  if (action === 'clean') return text(deps.fonts.clean())
  if (action === 'download' || action === 'update') {
    await context.onProgress?.('开始下载字体包，完成后会更新状态。')
    let lastSent = 0
    const result = await deps.fonts.downloadNow((progress) => {
      const now = deps.clock.nowSeconds()
      if (!progress.force && now - lastSent < 2) return
      lastSent = now
      return context.onProgress?.(`正在下载字体包...\n${progress.bar}\n预计剩余：${progress.etaText}`)
    })
    return text(result)
  }
  return text('用法：/steam fonts、/steam fonts download、/steam fonts clean')
}

const steamClearCache: CommandHandler = async (deps) => {
  const names = ['avatars', 'covers', 'covers_v', 'covers_h', 'avatar_frames']
  const cleared: string[] = []
  for (const name of names) {
    const directory = join(deps.resources.dataDir, name)
    try {
      await stat(directory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      return text(`清除缓存失败: ${formatError(error)}`)
    }
    try {
      await rm(directory, { recursive: true, force: true })
      cleared.push(directory)
    } catch (error) {
      return text(`清除缓存失败: ${formatError(error)}`)
    }
  }
  return text(cleared.length ? `已清除以下缓存目录：\n${cleared.join('\n')}` : '未找到任何缓存目录，无需清理。')
}

const steamClearAllIds: CommandHandler = async (deps) => text((await deps.runtime.admin.clearAllIds()).message)
const steamClearGroupIds: CommandHandler = async (deps, { args }) =>
  text((await deps.runtime.admin.removeGroup(argText(args, 'groupId'))).message)

const steamAllList: CommandHandler = async (deps, { args, context }) => {
  const rows = await deps.views.playerStatus.buildAllRows()
  if (argText(args, 'mode').trim().toLowerCase() === 'text') return text(formatAlllistText(rows))
  try {
    return image(await renderPlayerList(deps, sortRowsForImage(rows), context))
  } catch (error) {
    deps.logger.error(`全群玩家状态渲染失败: ${formatError(error)}`)
    return text('渲染图片失败')
  }
}

const steamPushGroup: CommandHandler = async (deps, { args, context }) => {
  const sid = await resolveSteamId(deps, argText(args, 'steamid'))
  if (!sid) return text('无法解析为有效SteamID，支持格式：17位SteamID64 / 个人资料链接 / 8位好友码')
  return text((await deps.runtime.admin.addPushRoute(context.groupId, sid, context.notifyTarget ?? null)).message)
}

const steamDelPushGroup: CommandHandler = async (deps, { args, context }) => {
  const sid = await resolveSteamId(deps, argText(args, 'steamid'))
  if (!sid) return text('无法解析为有效SteamID，支持格式：17位SteamID64 / 个人资料链接 / 8位好友码')
  const explicitTarget = Boolean(argText(args, 'targetGroup').trim())
  const groupId = argText(args, 'targetGroup').trim() || context.groupId
  return text((await deps.runtime.admin.removePushRoute(groupId, sid, { explicitTarget })).message)
}

const steamSyncGames: CommandHandler = async (deps, { args, context }) => {
  if (!isValidGroupId(context.groupId)) return text('请在需要同步游戏库的群聊中使用 /steam syncgames。')
  if (!hasApiKey(deps)) return text('未配置 Steam API Key，请先在插件配置中填写 steam_api_key。')
  if (!deps.runtime.state.runningGroups.has(context.groupId) || !deps.runtime.state.isMonitorEnabled(context.groupId)) {
    return text('本群尚未启动监控，请先使用 /steam on。')
  }
  if (!deps.runtime.state.steamIdsOf(context.groupId).length) return text('本群没有监控的 Steam 玩家，请先使用 /steam addid 添加。')
  if (!deps.ownedGames) return text('游戏库服务未初始化。')
  const announce = argText(args, 'param').trim().toLowerCase() === 'now'
  const result = await deps.ownedGames.syncGroupWithReport(context.groupId, announce)
  return text(`本群游戏库同步完成${announce ? '（含播报新增）' : '（仅更新基线）'}：${result.players} 位玩家，新建基线 ${result.baselines}，新增 ${result.added}，失败 ${result.failed}。`)
}

const steamMyGames: CommandHandler = async (deps, { args, context }) => {
  if (!deps.ownedGames) return text('游戏库服务未初始化。')
  if (!context.senderId) return text('无法识别当前用户，请稍后重试。')
  const query = argText(args, 'query').trim()
  const result = await deps.ownedGames.listForSender(context.senderId, query)
  if (result.error) return text(result.error)
  const sid = pyStr(result.steam_id || '')
  const playerName = deps.runtime.state.displayNameOf(sid, sid)
  const lines = [`${playerName} 的游戏库共 ${result.total_owned ?? 0} 款`]
  const syncedAt = formatTimestamp(result.synced_at)
  if (syncedAt) lines.push(`最近同步：${syncedAt}`)
  if (query) {
    const games = result.games || []
    if (games.length) {
      const matched = result.matched ?? games.length
      const shown = Math.min(games.length, 10)
      lines.push(`匹配 ${matched} 款，展示前 ${shown} 款：`)
      for (const game of games.slice(0, 10)) lines.push(`· ${pyStr(game.name || '')}（AppID ${pyStr(game.appid)}）`)
      if (matched > shown) lines.push('（结果较多，可让 AI 助手分页查询更多）')
    } else lines.push('没有找到匹配的游戏。')
  } else if (result.recent?.length) {
    lines.push('最近入库：')
    for (const game of result.recent.slice(0, 5)) {
      const stamp = formatTimestamp(game.added_at)
      lines.push(`· ${game.name}${stamp ? `（${stamp.slice(5)}）` : ''}`)
    }
  }
  return text(lines.join('\n'))
}

/** Every catalog key must have a real executor; this object is the registration source of truth. */
export const COMMAND_HANDLERS = {
  steamOn,
  steamAddId,
  steamDelId,
  steamBlacklist,
  steamAchievementBlacklist,
  steamGame,
  steamPrice,
  steamPx,
  steamList,
  steamConfig,
  steamSet,
  steamReset,
  steamRank,
  steamAllRank,
  steamRankOn,
  steamHelp,
  steamOpenbox,
  steamWho,
  zaiGanMa,
  steamOff,
  steamAchievementOn,
  steamAchievementOff,
  steamTestAchievementRender,
  steamTestGameStartRender,
  steamTestGameEndRender,
  steamTestOwnedRender,
  steamFonts,
  steamClearCache,
  steamClearAllIds,
  steamClearGroupIds,
  steamAllList,
  steamPushGroup,
  steamDelPushGroup,
  steamSyncGames,
  steamMyGames,
} satisfies Record<string, CommandHandler>

export type CommandHandlerKey = keyof typeof COMMAND_HANDLERS

export function commandHandlerKeys(): readonly string[] {
  return Object.keys(COMMAND_HANDLERS)
}

/** Execute an already parsed command. Unknown keys fail closed instead of silently doing nothing. */
export async function executeCommand(
  deps: CommandDeps,
  parsed: ParsedCommand,
  context: CommandContext,
): Promise<CommandResult> {
  const handler = COMMAND_HANDLERS[parsed.command.key as CommandHandlerKey]
  if (!handler) return text(`命令尚未实现：/${parsed.command.name}`)
  return handler(deps, {
    key: parsed.command.key,
    args: parsed.args,
    rawArgs: parsed.rawArgs,
    context,
  })
}

/** Convenience wrapper for hosts that parse immediately before execution. */
export async function executeCommandMessage(
  deps: CommandDeps,
  message: string,
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommand(message)
  if (!parsed.ok) return text(parsed.message)
  return executeCommand(deps, parsed, context)
}

export function commandUsage(key: string): string | null {
  const definition: CommandDefinition | undefined = COMMAND_CATALOG.find((item) => item.key === key)
  return definition ? usageFor(definition) : null
}

export type { CommandAchievements }
