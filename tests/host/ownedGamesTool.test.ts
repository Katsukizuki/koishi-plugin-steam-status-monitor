import { describe, expect, it, vi } from 'vitest'
import { createOwnedGamesTool } from '../../src/host/ownedGamesTool.js'
import type { OwnedGamesService } from '../../src/application/ownedGames/ownedGamesService.js'
import type { ToolCallContext } from '@chatluna/tool'

vi.mock('@chatluna/tool', () => ({ defineTool: (definition: unknown) => definition }))
vi.mock('@chatluna/schema', () => {
  const field = () => ({ description() { return this }, default() { return this } })
  return { Schema: { object: (value: unknown) => value, string: field, number: field } }
})

function createTool() {
  const listForSender = vi.fn(async () => ({ total_owned: 1 }))
  const tool = createOwnedGamesTool({ listForSender } as unknown as Pick<OwnedGamesService, 'listForSender'>)
  return { tool, listForSender }
}

describe('steam_owned_games tool', () => {
  it('queries only the sender platform binding and clamps pagination', async () => {
    const { tool, listForSender } = createTool()
    await tool.run!({ query: 'dota', offset: -5, limit: 999 }, { actor: { user: 'u1' }, location: { platform: 'test' } } as unknown as ToolCallContext)
    expect(listForSender).toHaveBeenCalledWith('test:u1', 'dota', 0, 50, undefined)
  })

  it('rejects calls without a sender identity', async () => {
    const { tool, listForSender } = createTool()
    expect(await tool.run!({ query: '', offset: 0, limit: 20 }, {} as ToolCallContext)).toHaveProperty('error')
    expect(listForSender).not.toHaveBeenCalled()
  })
})
