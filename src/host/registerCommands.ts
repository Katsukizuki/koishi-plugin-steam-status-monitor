/** 注册 35 条指令、价格选号拦截与 AI 工具；所有框架细节留在此文件。 */
import h from '@satorijs/element'
import type { Context } from 'cordis'
import { COMMAND_CATALOG, checkCommandPermission, parseCommand, parseCommandArguments, usageFor, type CommandDefinition } from '../application/commands/commandCatalog.js'
import { executeCommand, executePriceSelection } from '../application/commands/commandHandlers.js'
import type { CommandContext, CommandResult } from '../application/commands/commandTypes.js'
import { createOwnedGamesTool } from './ownedGamesTool.js'
import { createCommandDeps } from './commandDeps.js'
import { authorityOf, conversationKeyOf, notifyTargetOf, senderKeyOf, type HostSession } from './sessionAdapter.js'
import type { HostRuntime } from './createHostRuntime.js'

interface HostArgv {
  session: HostSession
  source?: string
  rest?: string
  args?: unknown[]
}

const COMMAND_HANDLED = Symbol('steamCommandHandled')

function commandContext(session: HostSession, rawArgs: string): CommandContext {
  const target = notifyTargetOf(session)
  return {
    groupId: target?.channelId ?? 'default',
    sessionKey: conversationKeyOf(session),
    senderId: senderKeyOf(session),
    senderPlatform: session.platform,
    senderName: typeof session.author?.name === 'string' ? session.author.name : undefined,
    notifyTarget: target,
    rawArgs,
  }
}

function normalizeCommandSource(content: string): string {
  const stripped = String(content ?? '')
    .replace(/^\s*\[CQ:at[^\]]*\]\s*/i, '')
    .replace(/^\s*@\S+\s+/, '')
    .trim()
  // v2 当前兼容层不自动解析 root.subcommand 的点号写法；统一转成已验证可用的空格语法。
  return stripped.replace(
    /^((?:\/|!|\.|。|／)\s*)?steam\.([A-Za-z0-9_-]+)(?=\s|$)/i,
    (_match, prefix: string | undefined, subcommand: string) => `${prefix ?? ''}steam ${subcommand}`,
  )
}

function commandSource(argv: { source?: unknown; rest?: unknown; args?: unknown }, session: HostSession): string {
  const raw = typeof argv.source === 'string' ? argv.source : session.content
  return normalizeCommandSource(raw)
}

async function sendCommandResult(session: HostSession, result: CommandResult): Promise<void> {
  if (result.kind === 'text') {
    await session.send(result.text)
    return
  }
  if (result.kind === 'image') {
    await session.send([h.image(result.data, result.mimeType ?? 'image/png')])
    return
  }
  if (result.kind === 'price_candidates') {
    await session.send(result.text)
    return
  }
  const elements = result.elements.map((element) => {
    if (element.type === 'text') return h.text(element.text)
    if (element.type === 'image_url') return h.image(element.url)
    return h.image(element.data, element.mimeType ?? 'image/png')
  })
  await session.send(elements)
}

export interface RegisterCommandsResult {
  /** 数字选号拦截；返回 true 表示消息已被消费。 */
  intercept(session: HostSession): boolean
  /** 停止接收新选号并等待已启动的选号任务结束。 */
  dispose(): Promise<void>
}

export function registerCommands(ctx: Context, host: HostRuntime): RegisterCommandsResult {
  const deps = createCommandDeps(host)
  const selectionsInFlight = new Set<string>()
  const selectionTasks = new Set<Promise<void>>()
  let disposed = false
  let disposal: Promise<void> | null = null
  ctx.middleware((session, next) => {
    const content = String(session.content ?? '')
    const normalized = normalizeCommandSource(content)
    if (normalized !== content.trim() && parseCommand(normalized).ok) session.content = normalized
    return next()
  }, true)
  const runDefinition = async (definition: CommandDefinition, argv: HostArgv): Promise<void> => {
    const session = argv.session
    const handled = session as HostSession & { [COMMAND_HANDLED]?: boolean }
    if (handled[COMMAND_HANDLED]) return
    handled[COMMAND_HANDLED] = true
    const source = commandSource(argv, session)
    const fromContent = parseCommand(source)
    let rawArgs = typeof argv.rest === 'string' ? argv.rest : Array.isArray(argv.args) ? argv.args.join(' ') : ''
    if (fromContent.ok && fromContent.command.key === definition.key) rawArgs = fromContent.rawArgs
    else if (definition.name.startsWith('steam ')) rawArgs = rawArgs.replace(/^steam(?:\s+|$)/i, '')
    const parsedArgs = parseCommandArguments(definition, rawArgs)
    if (!parsedArgs.ok) {
      await session.send(`${parsedArgs.message}\n${usageFor(definition)}`)
      return
    }
    const permission = checkCommandPermission(definition, { authority: authorityOf(session).authority, adminAuthority: host.config.adminAuthority, memberAuthority: host.config.memberAuthority })
    if (!permission.allowed) {
      await session.send(`权限不足：该指令需要权限等级 ${permission.requiredAuthority}，当前为 ${permission.actualAuthority}。`)
      return
    }
    try {
      const result = await executeCommand(deps, {
        command: definition,
        invokedAs: definition.name,
        rawArgs,
        args: parsedArgs.args,
      }, commandContext(session, rawArgs))
      await sendCommandResult(session, result)
    } catch (error) {
      host.logger.error(`[指令] /${definition.name} 执行失败: ${error}`)
      await session.send('指令执行失败，请查看后台日志。')
    }
  }

  let steamRoot: ReturnType<Context['command']> | null = null
  for (const definition of COMMAND_CATALOG) {
    const authority = definition.permission === 'admin' ? host.config.adminAuthority : host.config.memberAuthority
    let command: ReturnType<Context['command']>
    let aliases: string[]
    if (definition.name.startsWith('steam ')) {
      steamRoot ??= ctx.command('steam', 'Steam 状态监控')
      command = steamRoot.subcommand(definition.name.slice('steam '.length), definition.description, { authority })
      aliases = definition.aliases
        .filter((alias) => alias.startsWith('steam '))
        .map((alias) => alias.slice('steam '.length))
    } else {
      command = ctx.command(definition.name, definition.description, { authority })
      aliases = definition.aliases.filter((alias) => !COMMAND_CATALOG.some((item) => item.name === alias))
    }
    if (aliases.length) command.alias(...aliases)
    command.usage(definition.usage)
    command.action(async (argv) => runDefinition(definition, argv as unknown as HostArgv))
  }

  // Koishi 4 的当前兼容层可能只匹配根命令；根 action 手动分发空格子命令，子命令 action 作为另一条入口。
  steamRoot?.action(async (argv) => {
    const hostArgv = argv as unknown as HostArgv
    const source = commandSource(hostArgv, hostArgv.session)
    const parsed = parseCommand(source)
    if (parsed.ok) {
      await runDefinition(parsed.command, hostArgv)
      return
    }
    const rest = (typeof hostArgv.rest === 'string' ? hostArgv.rest : '').replace(/^steam(?:\s+|$)/i, '').trim()
    const token = rest.split(/\s+/)[0]?.toLowerCase().replace(/_/g, '-') ?? ''
    const definition = COMMAND_CATALOG.find((item) => {
      if (!item.name.startsWith('steam ')) return false
      const name = item.name.slice('steam '.length).toLowerCase().replace(/_/g, '-')
      const aliases = item.aliases
        .filter((alias) => alias.startsWith('steam '))
        .map((alias) => alias.slice('steam '.length).toLowerCase().replace(/_/g, '-'))
      return name === token || aliases.includes(token)
    })
    if (definition) {
      await runDefinition(definition, hostArgv)
      return
    }
    const lines = ['指令：steam', 'Steam 状态监控', '可用的子指令：']
    for (const item of COMMAND_CATALOG) {
      if (item.name.startsWith('steam ')) lines.push(`  ${item.name.slice('steam '.length)} ${item.description}`)
    }
    await hostArgv.session.send(lines.join('\n'))
  })

  const intercept = (session: HostSession): boolean => {
    if (disposed) return false
    const content = String(session.content ?? '').trim()
    if (!/^\d+$/.test(content)) return false
    const key = conversationKeyOf(session)
    const expired = host.priceCandidates.takeExpired(key)
    if (expired) {
      void session.send('候选已过期，请重新查询。')
      return true
    }
    const candidate = host.priceCandidates.get(key)
    const index = Number(content)
    if (!candidate || !Number.isSafeInteger(index) || index < 1 || index > candidate.games.length) return false
    if (selectionsInFlight.has(key)) return true
    selectionsInFlight.add(key)
    const context = commandContext(session, content)
    const task = (async () => {
      try {
        await sendCommandResult(session, await executePriceSelection(deps, context, content))
      } catch (error) {
        host.logger.error(`[价格选号] 执行失败: ${error}`)
        await session.send('价格查询失败，请稍后重试。')
      } finally {
        selectionsInFlight.delete(key)
      }
    })()
    selectionTasks.add(task)
    void task.then(
      () => selectionTasks.delete(task),
      () => selectionTasks.delete(task),
    )
    return true
  }

  ctx.on('chat/before-receive', (session) => {
    if (intercept(session as unknown as HostSession)) return true
  })
  if (ctx.tools) ctx.tools.define(createOwnedGamesTool(host.ownedService))
  return {
    intercept,
    dispose() {
      if (!disposal) {
        disposal = (async () => {
          disposed = true
          await Promise.allSettled([...selectionTasks])
          selectionTasks.clear()
          selectionsInFlight.clear()
        })()
      }
      return disposal
    },
  }
}
