/**
 * Host 无关的指令目录、参数解析与权限判断。
 *
 * 对应原插件 src/plugin/steam_status_monitor.py 的 @filter.command 注册面，以及
 * presentation/commands 中各 handler 的签名。QQ 官方机器人面板的 3 条命令由宿主平台负责，
 * 因此这里保留其余 35 条命令；本模块不 import 任何消息框架或宿主类型。
 */
import { normalizeAppid } from '../../domain/monitoring/gameFilter.js'

export type CommandPermission = 'admin' | 'member'
export type CommandArgKind = 'string' | 'integer' | 'number' | 'appid'

export interface CommandArg {
  name: string
  required?: boolean
  default?: unknown
  kind?: CommandArgKind
  /** 收集其余 token；用于价格关键词、备注和 BL 子命令。 */
  rest?: boolean
  /** 收集其余 token 为数组。 */
  variadic?: boolean
}

export interface CommandDefinition {
  /** 稳定键，供宿主注册与测试引用。 */
  key: string
  /** 不含前导 / 的规范命令名。 */
  name: string
  aliases: readonly string[]
  permission: CommandPermission
  description: string
  usage: string
  args: readonly CommandArg[]
}

export interface ParsedCommand {
  command: CommandDefinition
  invokedAs: string
  rawArgs: string
  args: Record<string, unknown>
}

export type CommandParseResult =
  | ({ ok: true } & ParsedCommand)
  | {
      ok: false
      code: 'unknown_command' | 'invalid_arguments'
      message: string
      command?: CommandDefinition
      invokedAs?: string
      usage?: string
    }

export interface CommandPermissionContext {
  /** 平台角色映射后的权限等级。 */
  authority: number
  adminAuthority: number
  memberAuthority: number
}

export interface CommandPermissionResult {
  allowed: boolean
  requiredAuthority: number
  actualAuthority: number
}

const command = (
  key: string,
  name: string,
  permission: CommandPermission,
  description: string,
  usage: string,
  args: readonly CommandArg[] = [],
  aliases: readonly string[] = [],
): CommandDefinition => Object.freeze({ key, name, permission, description, usage, args: Object.freeze(args), aliases: Object.freeze(aliases) })

const arg = (
  name: string,
  options: Omit<CommandArg, 'name'> = {},
): CommandArg => Object.freeze({ name, ...options })

/**
 * 35 条 application 命令。顺序与 AstrBot 注册顺序一致，便于宿主机械注册。
 * `在干嘛` 在 reference 中是 steamwho 的语义别名；这里保留独立注册项，
 * 同时在 steamwho.aliases 中记录该别名，精确规范名匹配优先于别名匹配。
 */
export const COMMAND_CATALOG: readonly CommandDefinition[] = Object.freeze([
  command('steamOn', 'steam on', 'admin', '手动启动 Steam 状态监控轮询（分群）', '/steam on'),
  command(
    'steamAddId', 'steam addid', 'admin', '添加 SteamID 到本群监控列表',
    '/steam addid <SteamID/链接/好友码> [@用户] [备注]',
    [arg('steamid', { required: true }), arg('atUser'), arg('nickname', { rest: true })],
  ),
  command(
    'steamDelId', 'steam delid', 'admin', '从监控组删除 SteamID',
    '/steam delid <SteamID/链接/好友码> [群号]',
    [arg('steamid', { required: true }), arg('groupId')],
  ),
  command(
    'steamBlacklist', 'steam BL', 'admin', '强制游戏黑名单',
    '/steam BL [AppID...] ｜ /steam BL list ｜ /steam BL del [AppID...]',
    [arg('arguments', { rest: true })], ['steam bl'],
  ),
  command(
    'steamAchievementBlacklist', 'steam achievement_blacklist', 'admin', '查看或管理成就查询黑名单',
    '/steam achievement_blacklist [list [text] [页码]] ｜ names ｜ del [AppID...|all]',
    [arg('arguments', { rest: true })],
    ['steam achievement_bl', 'steam achbl', 'steam ABL', 'steam abl'],
  ),
  command(
    'steamGame', 'steam game', 'member', '查询 Steam 游戏详情并生成详情卡片',
    '/steam game <Steam AppID>', [arg('appid', { required: true, kind: 'appid' })],
  ),
  command(
    'steamPrice', 'steam price', 'member', '价格查询；多个匹配时等待候选序号',
    '/steam price <游戏名或 Steam 链接>', [arg('query', { required: true, rest: true })],
  ),
  command(
    'steamPx', 'steam px', 'member', '价格查询快捷版，直接返回第一条匹配',
    '/steam px <游戏名或 Steam 链接>', [arg('query', { required: true, rest: true })],
  ),
  command('steamList', 'steam list', 'member', '列出本群所有玩家当前状态', '/steam list'),
  command('steamConfig', 'steam config', 'member', '显示当前插件配置（敏感信息已隐藏）', '/steam config'),
  command(
    'steamSet', 'steam set', 'admin', '设置可热更新的配置参数',
    '/steam set <参数> <值>', [arg('key', { required: true }), arg('value', { required: true, rest: true })],
  ),
  command('steamReset', 'steam rs', 'admin', '清除所有状态并初始化', '/steam rs'),
  command(
    'steamRank', 'steam rank', 'member', '查看本群玩家游戏时长排行榜',
    '/steam rank [week|month|天数]', [arg('period')],
  ),
  command(
    'steamAllRank', 'steam allrank', 'admin', '查看所有群玩家游戏时长排行榜',
    '/steam allrank [week|month|天数]', [arg('period')],
  ),
  command(
    'steamRankOn', 'steam rank_on', 'admin', '每日排行榜推送管理',
    '/steam rank_on [all|list|test|del [群号]]', [arg('param', { rest: true })],
  ),
  command('steamHelp', 'steam help', 'member', '显示所有指令帮助', '/steam help'),
  command(
    'steamOpenbox', 'steam openbox', 'member', '查询指定 SteamID 的全部 API 返回信息',
    '/steam openbox <SteamID/链接/好友码>', [arg('steamid', { required: true })],
  ),
  command(
    'steamWho', 'steamwho', 'member', '查询指定 QQ 或 OpenID 绑定的 Steam 玩家状态',
    '/steamwho [@用户|QQ|OpenID]', [arg('qq')], ['在干嘛'],
  ),
  command(
    'zaiGanMa', '在干嘛', 'member', 'steamwho 的中文别名',
    '/在干嘛 [@用户|QQ|OpenID]', [arg('qq')],
  ),
  command('steamOff', 'steam off', 'admin', '彻底停止本群 Steam 状态监控轮询', '/steam off'),
  command('steamAchievementOn', 'steam achievement_on', 'admin', '开启本群 Steam 成就推送', '/steam achievement_on'),
  command('steamAchievementOff', 'steam achievement_off', 'admin', '关闭本群 Steam 成就推送', '/steam achievement_off'),
  command(
    'steamTestAchievementRender', 'steam test_achievement_render', 'admin', '测试成就消息渲染效果',
    '/steam test_achievement_render <SteamID> <gameid> [数量]',
    [arg('steamid', { required: true }), arg('gameid', { required: true, kind: 'integer' }), arg('count', { kind: 'integer', default: 3 })],
  ),
  command(
    'steamTestGameStartRender', 'steam test_game_start_render', 'admin', '测试开始游戏图片渲染效果',
    '/steam test_game_start_render <SteamID> <gameid>',
    [arg('steamid', { required: true }), arg('gameid', { required: true, kind: 'integer' })],
  ),
  command(
    'steamTestGameEndRender', 'steam test_game_end_render', 'admin', '测试游戏结束图片渲染',
    '/steam test_game_end_render <SteamID> <gameid> [时长分钟] [结束时间] [提示]',
    [
      arg('steamid', { required: true }), arg('gameid', { required: true, kind: 'integer' }),
      arg('durationMin', { kind: 'number', default: 120 }), arg('endTime'), arg('tipText', { rest: true }),
    ],
  ),
  command(
    'steamTestOwnedRender', 'steam test_owned_render', 'admin', '测试新入库播报富卡渲染',
    '/steam test_owned_render <SteamID> <AppID> [plain]',
    [arg('steamid', { required: true }), arg('appid', { required: true, kind: 'integer' }), arg('mode')],
  ),
  command('steamFonts', 'steam fonts', 'admin', '字体包管理', '/steam fonts [download|clean]', [arg('param')]),
  command('steamClearCache', 'steam清除缓存', 'admin', '清除头像、封面等图片缓存', '/steam清除缓存'),
  command('steamClearAllIds', 'steam clear_allids', 'admin', '删除所有群聊的所有已监控 SteamID', '/steam clear_allids'),
  command(
    'steamClearGroupIds', 'steam clear_groupids', 'admin', '删除指定群聊的所有已监控 SteamID',
    '/steam clear_groupids <群号>', [arg('groupId', { required: true })],
  ),
  command(
    'steamAllList', 'steam alllist', 'admin', '所有群聊玩家状态',
    '/steam alllist [img|text]', [arg('mode')],
  ),
  command(
    'steamPushGroup', 'steam push_group', 'admin', '将本群加入指定 SteamID 的联动推送组',
    '/steam push_group <SteamID>', [arg('steamid', { required: true })],
  ),
  command(
    'steamDelPushGroup', 'steam delpush_group', 'admin', '将当前群或指定群移出联动推送组',
    '/steam delpush_group <SteamID> [群号]', [arg('steamid', { required: true }), arg('targetGroup')],
  ),
  command(
    'steamSyncGames', 'steam syncgames', 'admin', '手动同步本群玩家游戏库',
    '/steam syncgames [now]', [arg('param')],
  ),
  command(
    'steamMyGames', 'steam mygames', 'member', '查询本人绑定的 Steam 游戏库',
    '/steam mygames [关键词]', [arg('query', { rest: true })],
  ),
])

const COMMAND_PREFIX = /^[/.。／]*\s*/i

const normalizeCommandText = (value: string): string => value.trim().replace(/\s+/g, ' ')

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 返回命令名在原始消息中占用的字符数；参数部分的内部空白保持原样。 */
const matchedNameLength = (message: string, name: string, caseSensitive: boolean): number => {
  const pattern = normalizeCommandText(name).split(' ').map(escapeRegExp).join('\\s+')
  if (!pattern) return 0
  const match = message.match(new RegExp(`^${pattern}(?=\\s|$)`, caseSensitive ? '' : 'i'))
  return match?.[0].length ?? 0
}

/** 查找规范命令或别名；先精确匹配，再忽略大小写匹配，长别名优先避免前缀误匹配。 */
export function findCommand(message: string): { command: CommandDefinition; invokedAs: string; rawArgs: string } | null {
  const stripped = message.replace(COMMAND_PREFIX, '').trim()
  if (!stripped) return null

  for (const definition of COMMAND_CATALOG) {
    const length = matchedNameLength(stripped, definition.name, true)
    if (length) return { command: definition, invokedAs: definition.name, rawArgs: stripped.slice(length).trim() }
  }

  const aliases = COMMAND_CATALOG
    .flatMap((definition) => definition.aliases.map((alias) => ({ definition, alias })))
    .sort((a, b) => normalizeCommandText(b.alias).length - normalizeCommandText(a.alias).length)
  for (const { definition, alias } of aliases) {
    const length = matchedNameLength(stripped, alias, true)
    if (length) return { command: definition, invokedAs: alias, rawArgs: stripped.slice(length).trim() }
  }

  for (const definition of COMMAND_CATALOG) {
    const length = matchedNameLength(stripped, definition.name, false)
    if (length) return { command: definition, invokedAs: definition.name, rawArgs: stripped.slice(length).trim() }
  }
  for (const { definition, alias } of aliases) {
    const length = matchedNameLength(stripped, alias, false)
    if (length) return { command: definition, invokedAs: alias, rawArgs: stripped.slice(length).trim() }
  }
  return null
}

export function listCommands(permission?: CommandPermission): readonly CommandDefinition[] {
  return permission ? COMMAND_CATALOG.filter((item) => item.permission === permission) : COMMAND_CATALOG
}

/** 生成 usage；目录里显式给出的文案优先，缺失时才按参数声明拼接。 */
export function usageFor(definition: CommandDefinition): string {
  if (definition.usage) return definition.usage
  const parts = definition.args.map((item) => {
    const name = item.rest || item.variadic ? `<${item.name}...>` : `<${item.name}>`
    return item.required ? name : `[${name}]`
  })
  return [`/${definition.name}`, ...parts].join(' ')
}

function parseArgValue(item: CommandArg, raw: string): { ok: true; value: unknown } | { ok: false; message: string } {
  const text = raw.trim()
  if (item.kind === 'integer') {
    if (!/^[+-]?\d+$/.test(text)) return { ok: false, message: `${item.name} 应为整数` }
    const value = Number(text)
    if (!Number.isSafeInteger(value)) return { ok: false, message: `${item.name} 应为安全范围内的整数` }
    return { ok: true, value }
  }
  if (item.kind === 'number') {
    const value = Number(text)
    if (!text || !Number.isFinite(value)) return { ok: false, message: `${item.name} 应为数字` }
    return { ok: true, value }
  }
  if (item.kind === 'appid') {
    const value = normalizeAppid(text)
    if (value === null) return { ok: false, message: `${item.name} 应为有效 AppID` }
    return { ok: true, value }
  }
  return { ok: true, value: text }
}

/** 按目录声明解析位置参数；不访问事件、不产生副作用。 */
export function parseCommandArguments(definition: CommandDefinition, rawArgs: string): { ok: true; args: Record<string, unknown> } | { ok: false; message: string } {
  const matches = [...rawArgs.matchAll(/\S+/g)]
  const tokens = matches.map((match) => match[0])
  const args: Record<string, unknown> = {}
  let cursor = 0

  for (const item of definition.args) {
    if (item.rest) {
      const value = cursor < matches.length ? rawArgs.slice(matches[cursor]!.index).trim() : ''
      if (!value && item.required) return { ok: false, message: `缺少参数：${item.name}` }
      args[item.name] = value || (item.default ?? '')
      cursor = tokens.length
      continue
    }
    if (item.variadic) {
      const value = tokens.slice(cursor)
      if (!value.length && item.required) return { ok: false, message: `缺少参数：${item.name}` }
      args[item.name] = value.length ? value : item.default ?? []
      cursor = tokens.length
      continue
    }
    const token = tokens[cursor]
    if (token === undefined) {
      if (item.required) return { ok: false, message: `缺少参数：${item.name}` }
      args[item.name] = item.default ?? ''
      continue
    }
    const parsed = parseArgValue(item, token)
    if (!parsed.ok) return parsed
    args[item.name] = parsed.value
    cursor += 1
  }

  if (cursor < tokens.length) return { ok: false, message: `参数过多：${tokens[cursor]}` }
  return { ok: true, args }
}

/** 解析完整消息；未知命令与参数错误均以结构化结果返回。 */
export function parseCommand(message: string): CommandParseResult {
  const found = findCommand(message)
  if (!found) return { ok: false, code: 'unknown_command', message: '未知命令。' }
  const parsed = parseCommandArguments(found.command, found.rawArgs)
  if (!parsed.ok) {
    return {
      ok: false,
      code: 'invalid_arguments',
      message: parsed.message,
      command: found.command,
      invokedAs: found.invokedAs,
      usage: usageFor(found.command),
    }
  }
  return { ok: true, ...found, args: parsed.args }
}

/** 纯函数鉴权：admin/member 目录分类与宿主配置的数值阈值分别决定所需等级。 */
export function checkCommandPermission(
  definition: CommandDefinition,
  context: CommandPermissionContext,
): CommandPermissionResult {
  const requiredAuthority = definition.permission === 'admin' ? context.adminAuthority : context.memberAuthority
  return {
    allowed: context.authority >= requiredAuthority,
    requiredAuthority,
    actualAuthority: context.authority,
  }
}
