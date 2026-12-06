/** ChatLuna AI 工具：只按提问者绑定查询游戏库，绝不接受外部 SteamID。 */
import { defineTool } from '@chatluna/tool'
import { Schema } from '@chatluna/schema'
import type { OwnedGamesService } from '../application/ownedGames/ownedGamesService.js'

export interface OwnedGamesToolIdentity {
  platform?: string
  userId?: string
}

export function createOwnedGamesTool(service: Pick<OwnedGamesService, 'listForSender'>) {
  return defineTool({
    name: 'steam_owned_games',
    description: '查询当前提问者已绑定 Steam 账号的游戏库。可提供游戏名关键词、偏移量与返回数量；不会查询其他人的账号。',
    args: Schema.object({
      query: Schema.string().description('游戏名关键词，留空表示全部').default(''),
      offset: Schema.number().description('分页偏移量').default(0),
      limit: Schema.number().description('返回数量，1-50').default(20),
    }),
    traits: { effect: 'read', parallel: true, timeout: 30_000 },
    async run(rawArgs, call) {
      const args = rawArgs as { query?: unknown; offset?: unknown; limit?: unknown }
      const direct = call as unknown as OwnedGamesToolIdentity
      const userId = call.actor?.user ?? direct.userId
      if (!userId) return { error: '无法识别当前提问者，请改用 /steamwho 或 /steam mygames 指令。' }
      const platform = call.location?.platform ?? direct.platform
      const senderId = platform ? `${platform}:${userId}` : userId
      const offset = Math.max(0, Math.trunc(Number(args.offset) || 0))
      const limit = Math.max(1, Math.min(50, Math.trunc(Number(args.limit) || 20)))
      return service.listForSender(senderId, String(args.query ?? ''), offset, limit, call.signal)
    },
  })
}
