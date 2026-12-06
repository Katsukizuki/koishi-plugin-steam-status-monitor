import { describe, expect, it } from 'vitest'
import { createOwnedGamesHarness, games } from './ownedGamesHarness.js'

describe('LlmToolSecurityTests (ported from test_owned_games_llm_tool.py, service-level parts only)', () => {
  it('test_tool_queries_sender_binding_only', async () => {
    const h = createOwnedGamesHarness()
    h.fetchQueue.push(games(1))
    await h.service.syncAll(true)
    h.state.bindings.set('10001', { sid: '76561198000000001', nickname: '*' })
    h.fetchQueue.push(games(1))
    // AstrBot event.get_sender_id() 适配为宿主传入的 senderId；不接受外部 SteamID。
    const result = await h.service.listForSender('10001', 'dot', 3, 10)
    expect(result.steam_id).toBe('76561198000000001')
    expect(h.fetchCalls.map((call) => call.sid)).toEqual(['76561198000000001', '76561198000000001'])
  })

  it('test_sender_binding_cannot_be_overridden_by_query_pagination', async () => {
    const h = createOwnedGamesHarness()
    const result = await h.service.listForSender('10001', 'dot', 3, 10)
    expect(result).toEqual({ error: '当前用户尚未绑定 Steam 账号；请在群内使用 /steam addid SteamID @用户 绑定。' })
    expect(h.fetchCalls).toEqual([])
  })
})
