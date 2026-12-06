import { describe, expect, it, vi } from 'vitest'
import type { Context } from 'cordis'
import { registerCommands } from '../../src/host/registerCommands.js'
import { COMMAND_CATALOG } from '../../src/application/commands/commandCatalog.js'
import { executePriceSelection } from '../../src/application/commands/commandHandlers.js'
import { PriceCandidateCache } from '../../src/application/price/candidates.js'
import { ItadGame } from '../../src/infrastructure/itad/client.js'
import type { HostRuntime } from '../../src/host/createHostRuntime.js'

vi.mock('../../src/host/commandDeps.js', () => ({ createCommandDeps: () => ({}) }))
vi.mock('@chatluna/tool', () => ({ defineTool: (definition: unknown) => definition }))
vi.mock('@chatluna/schema', () => {
  const field = () => ({ description() { return this }, default() { return this } })
  return { Schema: { object: (value: unknown) => value, string: field, number: field } }
})
vi.mock('../../src/application/commands/commandHandlers.js', () => ({
  executeCommand: vi.fn(async () => ({ kind: 'text', text: 'ok' })),
  executePriceSelection: vi.fn(async () => ({ kind: 'text', text: 'selected' })),
}))

function createHost() {
  const commands: {
    name: string
    config: { authority?: number }
    action?: (argv: unknown) => Promise<void>
    aliases: string[]
    children: unknown[]
  }[] = []
  const listeners: ((session: unknown) => unknown)[] = []
  const middlewares: ((session: unknown, next: () => unknown) => unknown)[] = []
  const makeCommand = (name: string, config: { authority?: number }) => {
    const entry = {
      name,
      config,
      aliases: [] as string[],
      children: [] as unknown[],
      action: undefined as ((argv: unknown) => Promise<void>) | undefined,
    }
    commands.push(entry)
    return {
      alias(...aliases: string[]) { entry.aliases.push(...aliases); return this },
      usage() { return this },
      action(callback: (argv: unknown) => Promise<void>) { entry.action = callback; return this },
      subcommand(subName: string, _description: string, subConfig: { authority?: number }) {
        const child = makeCommand(`${name} ${subName}`, subConfig)
        entry.children.push(child)
        return child
      },
    }
  }
  const ctx = {
    command(name: string, _description: string, config: { authority?: number }) {
      return makeCommand(name, config)
    },
    on(_event: string, listener: (session: unknown) => unknown) { listeners.push(listener) },
    middleware(callback: (session: unknown, next: () => unknown) => unknown, prepend?: boolean) {
      if (prepend) middlewares.unshift(callback)
      else middlewares.push(callback)
      return () => {}
    },
  } as unknown as Context
  const host = {
    config: { adminAuthority: 3, memberAuthority: 1 },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    priceCandidates: new PriceCandidateCache(() => 100),
    ownedService: {},
  } as unknown as HostRuntime
  const registration = registerCommands(ctx, host)
  return { commands, listeners, middlewares, host, registration }
}

const session = (content: string, role = 'member') => ({
  platform: 'test', selfId: 'bot', userId: 'u1', channelId: '123', guildId: 'g1', isDirect: false,
  content, author: { role }, send: vi.fn(async (_content: unknown) => []),
})

describe('registerCommands', () => {
  it('registers all 35 catalog commands with aliases and authority', () => {
    const { commands } = createHost()
    const catalogCommands = commands.filter((command) => command.name !== 'steam')
    expect(catalogCommands).toHaveLength(35)
    expect(catalogCommands.map((command) => command.name).sort()).toEqual(COMMAND_CATALOG.map((command) => command.name).sort())
    expect(commands.find((command) => command.name === 'steam')!.children).toHaveLength(
      COMMAND_CATALOG.filter((command) => command.name.startsWith('steam ')).length,
    )
    expect(commands.find((command) => command.name === 'steam addid')!.config.authority).toBe(3)
    expect(commands.find((command) => command.name === 'steam list')!.config.authority).toBe(1)
    expect(commands.find((command) => command.name === 'steamwho')!.aliases).not.toContain('在干嘛')
    expect(commands.find((command) => command.name === '在干嘛')).toBeDefined()
  })

  it('executes member commands and rejects members on admin commands', async () => {
    const { commands } = createHost()
    const member = { ...session('/steam help'), content: '' }
    await commands.find((command) => command.name === 'steam help')!.action!({ session: member, args: [], rest: 'steam', source: '/steam help' })
    expect(member.send).toHaveBeenCalledWith('ok')
    const admin = session('/steam off')
    await commands.find((command) => command.name === 'steam off')!.action!({ session: admin, args: [], rest: 'steam', source: '/steam off' })
    expect(admin.send.mock.calls[0]![0]).toContain('权限不足')
  })

  it('strips a leading bot mention before parsing the command source', async () => {
    const { commands } = createHost()
    const member = { ...session('@巧克力 /steam help'), content: '' }
    await commands.find((command) => command.name === 'steam help')!.action!({ session: member, args: [], rest: 'steam', source: '@巧克力 /steam help' })
    expect(member.send).toHaveBeenCalledWith('ok')
  })

  it('falls back to the steam root action for space subcommands', async () => {
    const { commands } = createHost()
    const member = { ...session('/steam help'), content: '' }
    const root = commands.find((command) => command.name === 'steam')!
    await root.action!({ session: member, args: [], rest: 'steam', source: '/steam help' })
    expect(member.send).toHaveBeenCalledWith('ok')
  })

  it('does not execute twice when both root and child actions see one message', async () => {
    const { commands } = createHost()
    const member = { ...session('/steam help'), content: '' }
    const argv = { session: member, args: [], rest: 'steam', source: '/steam help' }
    await commands.find((command) => command.name === 'steam')!.action!(argv)
    await commands.find((command) => command.name === 'steam help')!.action!(argv)
    expect(member.send).toHaveBeenCalledTimes(1)
  })

  it('normalizes dotted aliases to the working space syntax', async () => {
    const { commands, middlewares } = createHost()
    const member = session('/steam.help')
    middlewares[0]!(member, () => undefined)
    expect(member.content).toBe('/steam help')
    await commands.find((command) => command.name === 'steam')!.action!({ session: member, args: [], rest: 'steam', source: '/steam.help' })
    expect(member.send).toHaveBeenCalledWith('ok')
  })

  it('normalizes bot mentions only for recognized Steam commands', () => {
    const { middlewares } = createHost()
    const next = vi.fn()
    const command = session('@巧克力 /steam help')
    middlewares[0]!(command, next)
    expect(command.content).toBe('/steam help')
    expect(next).toHaveBeenCalledOnce()
    const ordinary = session('@巧克力 你好')
    middlewares[0]!(ordinary, next)
    expect(ordinary.content).toBe('@巧克力 你好')
  })

  it('does not build the same candidate twice while a selection is in flight', async () => {
    const { host, registration } = createHost()
    host.priceCandidates.put('test\u0000bot\u0000123\u0000u1', [new ItadGame('1', 'One')])
    vi.mocked(executePriceSelection).mockClear()
    let finish!: (value: { kind: 'text'; text: string }) => void
    vi.mocked(executePriceSelection).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const first = session('1')
    const second = session('1')
    expect(registration.intercept(first)).toBe(true)
    expect(registration.intercept(second)).toBe(true)
    expect(executePriceSelection).toHaveBeenCalledTimes(1)
    finish({ kind: 'text', text: 'selected' })
    await Promise.resolve()
    await Promise.resolve()
    expect(first.send).toHaveBeenCalledWith('selected')
    expect(second.send).not.toHaveBeenCalled()
  })

  it('waits for in-flight price selections on dispose and rejects new ones', async () => {
    const { host, registration } = createHost()
    host.priceCandidates.put('test\u0000bot\u0000123\u0000u1', [new ItadGame('1', 'One')])
    let finish!: (value: { kind: 'text'; text: string }) => void
    vi.mocked(executePriceSelection).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const selected = session('1')
    expect(registration.intercept(selected)).toBe(true)

    let disposed = false
    const disposal = registration.dispose().then(() => { disposed = true })
    await Promise.resolve()
    expect(disposed).toBe(false)
    expect(registration.intercept(session('1'))).toBe(false)

    finish({ kind: 'text', text: 'selected' })
    await disposal
    expect(disposed).toBe(true)
    expect(selected.send).toHaveBeenCalledWith('selected')
  })

  it('consumes valid numeric price selections and leaves other messages alone', async () => {
    const { listeners, host, registration } = createHost()
    host.priceCandidates.put('test\u0000bot\u0000123\u0000u1', [new ItadGame('1', 'One')])
    const selected = session('1')
    expect(registration.intercept(selected)).toBe(true)
    expect(listeners[0]!(selected)).toBe(true)
    await Promise.resolve()
    expect(selected.send).toHaveBeenCalledWith('selected')
    expect(registration.intercept(session('hello'))).toBe(false)
    expect(registration.intercept(session('2'))).toBe(false)
  })
})
