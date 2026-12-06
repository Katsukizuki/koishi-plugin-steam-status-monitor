import { describe, expect, it, vi } from 'vitest'
import { createCapturingLogger, createFakeClock, createScriptedTransport, type ScriptedResponse } from '../helpers/harness.js'
import type { HttpTransport, HttpRequest } from '../../src/infrastructure/http/client.js'
import { HttpError } from '../../src/infrastructure/http/client.js'
import { SteamClient, normalizeBaseUrl, type SteamClientOptions } from '../../src/infrastructure/steam/client.js'
import { OwnedGamesInvisible, OwnedGamesRateLimited, SteamClientError } from '../../src/infrastructure/steam/errors.js'

const SECRET_KEY = 'SECRET_KEY_123456'
const SID = '76561198000000001'
const SID_URL = `https://steamcommunity.com/profiles/${SID}`

function createClient(script: ScriptedResponse[] = [], overrides: Partial<SteamClientOptions> = {}) {
  const { transport, requests } = createScriptedTransport(script)
  const { clock, sleep } = createFakeClock()
  const { logger, lines } = createCapturingLogger()
  const client = new SteamClient({
    transport,
    clock,
    logger,
    apiKey: SECRET_KEY,
    retryTimes: 2,
    apiBaseUrl: 'https://api.steampowered.com/',
    ...overrides,
  })
  return { client, requests, sleep, lines }
}

const player = (steamid: string, extra: Record<string, unknown> = {}) => ({
  steamid,
  personaname: `name-${steamid}`,
  ...extra,
})

const paramsOf = (request: HttpRequest) => new URL(request.url).searchParams

describe('fetchPlayerStatusesBatch', () => {
  it('batch connect error skips serial single lookup (ported from test_steam_batch.py)', async () => {
    const { client, requests } = createClient([
      { error: new HttpError('network', 'boom') },
      { error: new HttpError('network', 'boom') },
    ])
    const single = vi.spyOn(client, 'fetchPlayerStatus')

    const result = await client.fetchPlayerStatusesBatch(['s1', 's2'], 2)

    expect(result.size).toBe(0)
    expect(single).not.toHaveBeenCalled()
    expect(requests).toHaveLength(2)
  })

  it('requests 100 ids at a time and maps every player back to its steamid', async () => {
    const ids = Array.from({ length: 250 }, (_, index) => `76561198000000${String(index).padStart(4, '0')}`)
    let cursor = 0
    const { transport, requests } = createScriptedTransport(
      [100, 100, 50].map((size) => {
        const slice = ids.slice(cursor, cursor + size)
        cursor += size
        return { body: { response: { players: slice.map((id) => player(id, { gameid: '570', personastate: 1 })) } } }
      }),
    )
    const { clock } = createFakeClock()
    const { logger } = createCapturingLogger()
    const client = new SteamClient({ transport, clock, logger, apiKey: 'k', retryTimes: 2 })

    const result = await client.fetchPlayerStatusesBatch(ids)

    expect(requests).toHaveLength(3)
    expect([...result.keys()]).toEqual(ids)
    expect(result.get(ids[0])).toEqual({
      name: `name-${ids[0]}`,
      gameid: '570',
      lastlogoff: null,
      gameextrainfo: null,
      personastate: 1,
      avatarfull: null,
      avatar: null,
    })
    for (const [index, request] of requests.entries()) {
      const url = new URL(request.url)
      expect(url.pathname).toBe('/ISteamUser/GetPlayerSummaries/v2/')
      expect(url.searchParams.get('key')).toBe('k')
      expect(request.timeoutMs).toBe(15000)
      expect(url.searchParams.get('steamids')!.split(',')).toHaveLength([100, 100, 50][index]!)
    }
  })

  it('warns about ids missing from the response and leaves them out of the result', async () => {
    const { client, lines } = createClient([{ body: { response: { players: [player('s1')] } } }])

    const result = await client.fetchPlayerStatusesBatch(['s1', 's2', 's3'])

    expect([...result.keys()]).toEqual(['s1'])
    expect(lines).toEqual(["warn | [批量查询] 以下 SteamID 在响应中缺失（可能无效/隐私）: ['s2', 's3']"])
  })

  it('only accepts players whose steamid is in the requested batch', async () => {
    const { client } = createClient([{ body: { response: { players: [player('s1'), player('intruder')] } } }])

    const result = await client.fetchPlayerStatusesBatch(['s1'])

    expect([...result.keys()]).toEqual(['s1'])
  })

  it('degrades a non-dict response to an empty batch instead of failing the round', async () => {
    const { client, requests, lines } = createClient([{ body: { response: 'Forbidden' } }])

    const result = await client.fetchPlayerStatusesBatch(['s1'])

    expect(result.size).toBe(0)
    expect(requests).toHaveLength(1)
    expect(lines).toEqual([
      "warn | [批量查询] Steam 返回异常响应（类型=str，值='Forbidden'），疑似 API Key 无效或触发限流，本批降级处理",
      "warn | [批量查询] 以下 SteamID 在响应中缺失（可能无效/隐私）: ['s1']",
    ])
  })

  it('retries a failing batch, then skips only that batch and carries on with the next one', async () => {
    const ids = Array.from({ length: 101 }, (_, index) => `76561198000000${String(index).padStart(4, '0')}`)
    const { client, requests, sleep, lines } = createClient([
      { status: 502, body: 'bad gateway' },
      { status: 502, body: 'bad gateway' },
      { body: { response: { players: [player(ids[100]!)] } } },
    ])

    const result = await client.fetchPlayerStatusesBatch(ids, 2)

    expect([...result.keys()]).toEqual([ids[100]])
    expect(requests).toHaveLength(3)
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([1000])
    expect(lines).toEqual([
      'warn | [批量查询] 失败: Error: HTTP 502 (本批 100 个 ID, 第1次重试)',
      'warn | [批量查询] 失败: Error: HTTP 502 (本批 100 个 ID, 第2次重试)',
      'error | [批量查询] 本批彻底失败，跳过本轮（不再串行单查，避免把主循环拖死）: 100 个 ID',
    ])
  })

  it('retains players collected before a malformed entry made the attempt fail', async () => {
    const { client, lines } = createClient([
      { body: { response: { players: [player('s1'), 'not-a-player'] } } },
      { status: 500, body: 'server error' },
    ])

    const result = await client.fetchPlayerStatusesBatch(['s1', 's2'], 2)

    // 与原实现一致：第一次尝试已写入 result 的玩家不会因为后续失败被撤回
    expect([...result.keys()]).toEqual(['s1'])
    expect(lines[0]).toBe("warn | [批量查询] 失败: Error: 'str' object has no attribute 'get' (本批 2 个 ID, 第1次重试)")
    expect(lines[1]).toBe('warn | [批量查询] 失败: Error: HTTP 500 (本批 2 个 ID, 第2次重试)')
    expect(lines[2]).toBe('error | [批量查询] 本批彻底失败，跳过本轮（不再串行单查，避免把主循环拖死）: 2 个 ID')
  })

  it('returns an empty map without sending anything for an empty list or a missing key', async () => {
    const keyless = createClient([], { apiKey: '' })
    expect((await keyless.client.fetchPlayerStatusesBatch(['s1'])).size).toBe(0)
    expect(keyless.requests).toHaveLength(0)

    const empty = createClient()
    expect((await empty.client.fetchPlayerStatusesBatch([])).size).toBe(0)
    expect(empty.requests).toHaveLength(0)
  })

  it('makes no request and logs nothing when retries are disabled', async () => {
    const { client, requests, lines } = createClient()

    expect((await client.fetchPlayerStatusesBatch(['s1'], 0)).size).toBe(0)

    expect(requests).toHaveLength(0)
    expect(lines).toEqual([])
  })

  it('treats a non-JSON body as a failed attempt', async () => {
    const { client, requests, sleep } = createClient([
      { body: '<html>rate limited</html>' },
      { body: { response: { players: [player('s1')] } } },
    ])

    const result = await client.fetchPlayerStatusesBatch(['s1'])

    expect([...result.keys()]).toEqual(['s1'])
    expect(requests).toHaveLength(2)
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([1000])
  })
})

describe('fetchPlayerStatus', () => {
  it('returns the seven status fields, defaulting personastate to 0 only when it is missing', async () => {
    const { client } = createClient([
      {
        body: {
          response: {
            players: [
              {
                steamid: SID,
                personaname: 'Alice',
                gameid: '440',
                gameextrainfo: 'Team Fortress 2',
                lastlogoff: 1700000000,
                avatar: 'https://cdn/a.jpg',
                avatarfull: 'https://cdn/a_full.jpg',
              },
            ],
          },
        },
      },
    ])

    expect(await client.fetchPlayerStatus(SID)).toEqual({
      name: 'Alice',
      gameid: '440',
      lastlogoff: 1700000000,
      gameextrainfo: 'Team Fortress 2',
      personastate: 0,
      avatarfull: 'https://cdn/a_full.jpg',
      avatar: 'https://cdn/a.jpg',
    })

    const explicitNull = createClient([{ body: { response: { players: [{ steamid: SID, personastate: null }] } } }])
    expect((await explicitNull.client.fetchPlayerStatus(SID))!.personastate).toBeNull()
  })

  it('retries with 1s and 2s backoff, then gives up with null and an error line', async () => {
    const { client, requests, sleep, lines } = createClient([
      { status: 500, body: 'oops' },
      { status: 500, body: 'oops' },
      { status: 500, body: 'oops' },
      { body: { response: { players: [player(SID)] } } },
    ])

    expect(await client.fetchPlayerStatus(SID, 3)).toBeNull()

    expect(requests).toHaveLength(3)
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([1000, 2000])
    expect(lines).toEqual([
      'warn | 拉取 Steam 状态失败: Error: HTTP 500 (SteamID: 76561198000000001, 第1次重试)',
      'warn | 拉取 Steam 状态失败: Error: HTTP 500 (SteamID: 76561198000000001, 第2次重试)',
      'warn | 拉取 Steam 状态失败: Error: HTTP 500 (SteamID: 76561198000000001, 第3次重试)',
      'error | SteamID 76561198000000001 状态获取失败，已重试3次',
    ])
  })

  it('succeeds on a later attempt without logging an error', async () => {
    const { client, requests, sleep, lines } = createClient([
      { status: 500, body: 'oops' },
      { body: { response: { players: [player(SID, { personastate: 1 })] } } },
      { body: { response: { players: [] } } },
    ])

    expect(await client.fetchPlayerStatus(SID, 3)).toMatchObject({ name: `name-${SID}`, personastate: 1 })

    expect(requests).toHaveLength(2)
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([1000])
    expect(lines).toHaveLength(1)
  })

  it('reports a non-dict response with the Python type name and value', async () => {
    const { client, lines } = createClient([
      { body: { response: 'Forbidden' } },
      { body: { response: null } },
      { body: { response: {} } },
      { body: { response: { players: [] } } },
      { body: '"Forbidden"' },
    ])

    expect(await client.fetchPlayerStatus(SID, 5)).toBeNull()

    expect(lines).toEqual([
      "warn | 拉取 Steam 状态失败: Error: Steam 返回异常响应（类型=str，值='Forbidden'），疑似 API Key 无效或触发限流 (SteamID: 76561198000000001, 第1次重试)",
      'warn | 拉取 Steam 状态失败: Error: Steam 返回异常响应（类型=NoneType，值=None），疑似 API Key 无效或触发限流 (SteamID: 76561198000000001, 第2次重试)',
      'warn | 拉取 Steam 状态失败: Error: 响应中无玩家数据 (SteamID: 76561198000000001, 第3次重试)',
      'warn | 拉取 Steam 状态失败: Error: 响应中无玩家数据 (SteamID: 76561198000000001, 第4次重试)',
      // 整个响应不是对象：Python 在 data.get('response') 处就抛 AttributeError
      "warn | 拉取 Steam 状态失败: Error: 'str' object has no attribute 'get' (SteamID: 76561198000000001, 第5次重试)",
      'error | SteamID 76561198000000001 状态获取失败，已重试5次',
    ])
  })

  it('rejects empty players and malformed player entries', async () => {
    const empty = createClient([{ body: { response: { players: [] } } }, { body: { response: { players: null } } }])
    expect(await empty.client.fetchPlayerStatus(SID, 2)).toBeNull()
    expect(empty.lines.filter((line) => line.includes('响应中无玩家数据'))).toHaveLength(2)

    const malformed = createClient([{ body: { response: { players: ['x'] } } }, { body: { response: { players: 5 } } }])
    expect(await malformed.client.fetchPlayerStatus(SID, 2)).toBeNull()
    expect(malformed.lines[0]).toContain("'str' object has no attribute 'get'")
    expect(malformed.lines[1]).toContain("'int' object is not subscriptable")
  })

  it('does not attempt anything when retries are disabled', async () => {
    const { client, requests, lines } = createClient()

    expect(await client.fetchPlayerStatus(SID, 0)).toBeNull()

    expect(requests).toHaveLength(0)
    expect(lines).toEqual(['error | SteamID 76561198000000001 状态获取失败，已重试0次'])
  })

  it('stops retrying as soon as the caller aborts', async () => {
    const controller = new AbortController()
    const request = vi.fn(async () => {
      controller.abort()
      throw new HttpError('network', 'boom')
    })
    const { clock, sleep } = createFakeClock()
    const { logger } = createCapturingLogger()
    const client = new SteamClient({
      transport: { request } as unknown as HttpTransport,
      clock,
      logger,
      apiKey: 'k',
      retryTimes: 3,
    })

    const error = await client.fetchPlayerStatus(SID, 3, controller.signal).catch((err: unknown) => err)

    expect((error as Error).name).toBe('AbortError')
    expect(request).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()
  })
})

describe('fetchOwnedGames (ported from test_owned_games_client.py)', () => {
  it('test_minimal_params_and_parse', async () => {
    const { client, requests } = createClient([
      {
        body: {
          response: {
            game_count: 2,
            games: [
              { appid: 10, playtime_forever: 5 },
              { appid: 20, playtime_forever: 0 },
            ],
          },
        },
      },
    ])

    const games = await client.fetchOwnedGames(SID)

    expect(games.map((game) => game.appid)).toEqual([10, 20])
    const request = requests[0]!
    // Key 必须随查询参数传递、不得出现在路径里。原断言检查的是 params 对象与“不含 key 的 url 字符串”；
    // 这里出站层只接收完整地址，所以改为检查路径与参数。
    expect(paramsOf(request).get('key')).toBe(SECRET_KEY)
    expect(new URL(request.url).pathname).toBe('/IPlayerService/GetOwnedGames/v1/')
    expect(request.url.startsWith(`https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/?`)).toBe(true)
    expect(paramsOf(request).get('steamid')).toBe(SID)
    expect(paramsOf(request).get('include_appinfo')).toBe('0')
    expect(paramsOf(request).get('include_played_free_games')).toBe('1')
    expect(request.timeoutMs).toBe(20000)
  })

  it('test_include_appinfo_flag', async () => {
    const { client, requests } = createClient([
      { body: { response: { game_count: 1, games: [{ appid: 1 }] } } },
    ])

    await client.fetchOwnedGames(SID, true, false)

    const params = paramsOf(requests[0]!)
    expect(params.get('include_appinfo')).toBe('1')
    expect(params.get('include_played_free_games')).toBe('0')
  })

  it('test_count_mismatch_tolerated', async () => {
    const { client, requests, lines } = createClient([
      { body: { response: { game_count: 3, games: [{ appid: 1 }, { appid: 2 }] } } },
    ])

    const games = await client.fetchOwnedGames(SID)

    expect(games.map((game) => game.appid)).toEqual([1, 2])
    expect(requests).toHaveLength(1)
    expect(lines).toEqual([`warn | [游戏库] game_count 与列表长度不一致: 3 != 2 (SteamID: ${SID})`])
  })

  it('test_empty_library_returns_empty_list', async () => {
    const { client, requests } = createClient([{ body: { response: { game_count: 0 } } }])

    const games = await client.fetchOwnedGames(SID)

    expect(games).toEqual([])
    expect(requests).toHaveLength(1)
  })

  it('test_invisible_raises_without_retry', async () => {
    const { client, requests } = createClient([{ body: { response: {} } }])

    const error = await client.fetchOwnedGames(SID).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(OwnedGamesInvisible)
    expect((error as Error).message).toContain('游戏详情')
    expect(requests).toHaveLength(1)
  })

  it('test_rate_limited_raises_without_retry', async () => {
    const { client, requests } = createClient([{ status: 429, body: '' }])

    const error = await client.fetchOwnedGames(SID).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(OwnedGamesRateLimited)
    expect(requests).toHaveLength(1)
  })

  it('test_network_error_retries_then_fails_sanitized', async () => {
    const { client, requests } = createClient([
      { error: new HttpError('network', 'boom') },
      { error: new HttpError('network', 'boom2') },
    ])

    const error = await client.fetchOwnedGames(SID).catch((err: unknown) => err)

    expect(requests).toHaveLength(2)
    const message = (error as Error).message
    expect(error).toBeInstanceOf(SteamClientError)
    expect(error).not.toBeInstanceOf(OwnedGamesRateLimited)
    expect(message).not.toContain(SECRET_KEY)
    expect(message).not.toContain('https://')
  })

  it('test_500_retries_then_succeeds', async () => {
    const { client, requests } = createClient([
      { status: 500, body: '' },
      { body: { response: { game_count: 1, games: [{ appid: 7 }] } } },
    ])

    const games = await client.fetchOwnedGames(SID)

    expect(games.map((game) => game.appid)).toEqual([7])
    expect(requests).toHaveLength(2)
  })

  it('test_missing_key_raises', async () => {
    const { client, requests } = createClient([], { apiKey: '' })

    await expect(client.fetchOwnedGames(SID)).rejects.toBeInstanceOf(SteamClientError)
    expect(requests).toHaveLength(0)
  })

  it('rejects malformed steam ids before sending anything and trims whitespace', async () => {
    const { client, requests } = createClient([{ body: { response: { game_count: 0 } } }])

    await expect(client.fetchOwnedGames('')).rejects.toThrow('SteamID 格式无效')
    await expect(client.fetchOwnedGames('abc')).rejects.toThrow('SteamID 格式无效')
    await expect(client.fetchOwnedGames('7656119800000000a')).rejects.toThrow('SteamID 格式无效')
    await expect(client.fetchOwnedGames(`  ${SID}  `)).resolves.toEqual([])
    expect(paramsOf(requests[0]!).get('steamid')).toBe(SID)
    expect(requests).toHaveLength(1)
  })

  it('treats other 4xx responses as fatal and keeps the status in the message', async () => {
    const { client, requests, lines } = createClient([{ status: 403, body: 'forbidden' }])

    const error = await client.fetchOwnedGames(SID).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(SteamClientError)
    expect((error as Error).message).toBe('Steam 游戏库请求失败（HTTP 403）')
    expect(requests).toHaveLength(1)
    expect(lines).toEqual([])
  })

  it('retries once per bad payload shape and reports each with its own reason', async () => {
    const { client, lines } = createClient([
      { body: '<html>maintenance</html>' },
      { body: '[]' },
      { body: { response: 'nope' } },
      { body: { response: { game_count: 9 } } },
      { body: { response: { game_count: 1 } } },
    ])

    for (let attempt = 0; attempt < 5; attempt++) {
      await expect(client.fetchOwnedGames(SID, false, true, 1)).rejects.toThrow('Steam 游戏库请求失败')
    }

    expect(lines).toEqual([
      `warn | 读取 Steam 游戏库失败: Error: 响应 JSON 解析失败: JSONDecodeError (SteamID: ${SID}, 第1次尝试)`,
      `warn | 读取 Steam 游戏库失败: Error: 响应 JSON 解析失败: AttributeError (SteamID: ${SID}, 第1次尝试)`,
      `warn | 读取 Steam 游戏库失败: Error: 响应结构异常（类型=str） (SteamID: ${SID}, 第1次尝试)`,
      `warn | 读取 Steam 游戏库失败: Error: 响应缺少游戏列表（game_count=9） (SteamID: ${SID}, 第1次尝试)`,
      `warn | 读取 Steam 游戏库失败: Error: 响应缺少游戏列表（game_count=1） (SteamID: ${SID}, 第1次尝试)`,
    ])
  })

  it('drops entries without an integer appid', async () => {
    const { client, lines } = createClient([
      {
        body: {
          response: {
            games: [{ appid: 1 }, { appid: '2' }, { playtime_forever: 3 }, { appid: 4.5 }, null, { appid: 6 }],
          },
        },
      },
    ])

    const games = await client.fetchOwnedGames(SID)

    expect(games.map((game) => game.appid)).toEqual([1, 6])
    expect(lines).toEqual([])
  })

  it('warns for every failed attempt and never leaks the request url', async () => {
    const { client, lines } = createClient([
      { error: new HttpError('timeout', '请求超时') },
      { error: new HttpError('timeout', '请求超时') },
    ])

    await client.fetchOwnedGames(SID).catch(() => undefined)

    expect(lines).toEqual([
      `warn | 读取 Steam 游戏库失败: HttpError: 请求超时 (SteamID: ${SID}, 第1次尝试)`,
      `warn | 读取 Steam 游戏库失败: HttpError: 请求超时 (SteamID: ${SID}, 第2次尝试)`,
    ])
    expect(lines.join('\n')).not.toContain(SECRET_KEY)
  })
})

describe('resolveSteamInput', () => {
  it('accepts the five documented formats', async () => {
    const { client, requests } = createClient([{ body: { response: { success: 1, steamid: SID } } }])

    expect(await client.resolveSteamInput(SID)).toBe(SID)
    expect(await client.resolveSteamInput(SID_URL)).toBe(SID)
    expect(await client.resolveSteamInput('https://steamcommunity.com/id/alice/')).toBe(SID)
    expect(await client.resolveSteamInput(`https://s.team/p/${SID}`)).toBe(SID)
    expect(await client.resolveSteamInput(`s.team/p/${SID}`)).toBe(SID)

    expect(requests).toHaveLength(1)
    const url = new URL(requests[0]!.url)
    expect(url.pathname).toBe('/ISteamUser/ResolveVanityURL/v1/')
    expect(url.searchParams.get('vanityurl')).toBe('alice')
    expect(url.searchParams.get('key')).toBe(SECRET_KEY)
  })

  it('turns a friend code into a SteamID64 with exact integer arithmetic', async () => {
    const { client, requests } = createClient()

    expect(await client.resolveSteamInput('12345678')).toBe('76561197972611406')
    expect(await client.resolveSteamInput('00123456')).toBe('76561197960389184')
    expect(await client.resolveSteamInput('0')).toBe('76561197960265728')
    expect(await client.resolveSteamInput('１２３４５６７８')).toBe('76561197972611406')
    expect(requests).toHaveLength(0)
  })

  it('returns null for anything it cannot parse', async () => {
    const { client, requests } = createClient()

    const invalid: unknown[] = [
      '',
      '   ',
      'abc',
      '1234567890123456',
      '123456789012345678',
      'https://example.com/x',
      'steamcommunity.com/id/',
      'https://steamcommunity.com/profiles/123',
      null,
      123,
    ]
    for (const raw of invalid) {
      expect(await client.resolveSteamInput(raw), String(raw)).toBeNull()
    }
    expect(requests).toHaveLength(0)
  })

  it('resolves vanity names to null on non-200, on failure payloads and on network errors', async () => {
    const { client, lines } = createClient([
      { status: 500, body: '' },
      { body: { response: { success: 42 } } },
      { body: 'not json' },
      { body: {} },
      { body: { response: { success: true, steamid: SID } } },
    ])
    const vanity = (name: string) => client.resolveSteamInput(`https://steamcommunity.com/id/${name}`)

    expect(await vanity('http-error')).toBeNull()
    expect(await vanity('failed')).toBeNull()
    expect(await vanity('bad-json')).toBeNull()
    expect(await vanity('no-response')).toBeNull()
    expect(await vanity('bool-success')).toBe(SID)

    expect(lines).toHaveLength(4)
    expect(lines[0]).toBe('warn | [vanity解析] HTTP 500 (vanity=http-error)')
    expect(lines[1]).toBe('warn | [vanity解析] 失败 success=42 (vanity=failed)')
    expect(lines[2]).toMatch(/^warn \| \[vanity解析\] 异常: .+ \(vanity=bad-json\)$/)
    expect(lines[3]).toBe('warn | [vanity解析] 失败 success=0 (vanity=no-response)')
  })

  it('does not resolve vanity names without a key', async () => {
    const { client, requests } = createClient([], { apiKey: '' })

    expect(await client.resolveSteamInput('https://steamcommunity.com/id/alice')).toBeNull()
    expect(requests).toHaveLength(0)
  })
})

describe('fetchPlayerSummary', () => {
  it('returns the raw first player and null when there is none', async () => {
    const { client, requests } = createClient([
      { body: { response: { players: [{ steamid: SID, personaname: 'Alice', communityvisibilitystate: 3 }] } } },
      { body: { response: { players: [] } } },
    ])

    expect(await client.fetchPlayerSummary(SID)).toEqual({
      steamid: SID,
      personaname: 'Alice',
      communityvisibilitystate: 3,
    })
    expect(await client.fetchPlayerSummary(SID)).toBeNull()
    expect(paramsOf(requests[0]!).get('steamids')).toBe(SID)
    expect(requests[0]!.timeoutMs).toBe(15000)
  })

  it('requires a key and turns any upstream failure into a sanitized SteamClientError', async () => {
    const { client, requests, lines } = createClient([
      { status: 403, body: 'forbidden' },
      { body: { response: null } },
    ])

    await expect(createClient([], { apiKey: '' }).client.fetchPlayerSummary(SID)).rejects.toThrow(
      '未配置 Steam API Key',
    )

    const forbidden = await client.fetchPlayerSummary(SID).catch((err: unknown) => err)
    expect(forbidden).toBeInstanceOf(SteamClientError)
    expect((forbidden as Error).message).toBe(
      'Steam API 请求失败: Error: HTTP status 403 for: /ISteamUser/GetPlayerSummaries/v2/',
    )

    const malformed = await client.fetchPlayerSummary(SID).catch((err: unknown) => err)
    expect(malformed).toBeInstanceOf(SteamClientError)
    expect((malformed as Error).message).toBe(
      "Steam API 请求失败: Error: 'NoneType' object has no attribute 'get'",
    )

    expect(requests).toHaveLength(2)
    expect(lines).toHaveLength(2)
    expect(lines.join('\n')).not.toContain(SECRET_KEY)
  })
})

describe('game names', () => {
  const details = (gid: string, name: string | null) => ({ body: { [gid]: { success: true, data: { name } } } })
  const label = (request: HttpRequest) => {
    const params = paramsOf(request)
    return `${params.get('appids')}:${params.get('l')}`
  }

  it('prefers the schinese name, falls back to english, then to the fallback name', async () => {
    const { client, requests, lines } = createClient([
      details('570', null),
      details('570', 'Dota 2'),
      details('440', null),
      details('440', null),
      details('440', 'Recovered'),
      details('10', 'Counter-Strike 2'),
    ])

    expect(await client.getChineseGameName('570', 'fallback')).toBe('Dota 2')
    expect(await client.getChineseGameName('570', 'fallback')).toBe('Dota 2')
    expect(await client.getChineseGameName('440', 'fallback')).toBe('fallback')
    expect(await client.getChineseGameName('440', 'fallback')).toBe('Recovered')
    expect(await client.getChineseGameName(10)).toBe('Counter-Strike 2')

    expect(requests.map(label)).toEqual([
      '570:schinese',
      '570:en',
      '440:schinese',
      '440:en',
      '440:schinese',
      '10:schinese',
    ])
    expect(requests.every((request) => request.timeoutMs === 10000)).toBe(true)
    expect(new URL(requests[0]!.url).pathname).toBe('/api/appdetails')
    expect(lines).toEqual([])
  })

  it('aborts the whole lookup on a malformed response without caching a fallback', async () => {
    const { client, requests, lines } = createClient([
      { body: { '570': null } },
      { status: 502, body: 'bad gateway' },
      details('570', 'Recovered'),
    ])

    expect(await client.getChineseGameName('570', 'fallback')).toBe('fallback')
    expect(await client.getChineseGameName('570', 'fallback')).toBe('fallback')
    expect(await client.getChineseGameName('570', 'fallback')).toBe('Recovered')

    // 前两次各只发了一个请求：形态异常会中断整次查询，不再尝试英文
    expect(requests).toHaveLength(3)
    expect(lines).toEqual([
      "warn | 获取游戏名失败: 'NoneType' object has no attribute 'get' (gameid=570)",
      expect.stringMatching(/^warn \| 获取游戏名失败: .+ \(gameid=570\)$/),
    ])
  })

  it('treats an empty gameid as not in game and skips the request', async () => {
    const { client, requests } = createClient()

    expect(await client.getChineseGameName(null, 'Left 4 Dead 2')).toBe('Left 4 Dead 2')
    expect(await client.getChineseGameName('', '')).toBe('未知游戏')
    expect(await client.getChineseGameName(0)).toBe('未知游戏')
    expect(await client.getChineseGameName('0', 'CS2')).toBe('CS2')
    expect(requests).toHaveLength(0)
  })

  it('returns a [zh, en] pair from getGameNames and reuses it from the cache', async () => {
    const { client, requests } = createClient([
      details('570', '刀塔 2'),
      details('570', 'Dota 2'),
      details('570', 'Never requested'),
      details('570', 'Never requested'),
    ])

    expect(await client.getGameNames(570)).toEqual(['刀塔 2', 'Dota 2'])
    expect(await client.getGameNames('570')).toEqual(['刀塔 2', 'Dota 2'])
    // get_chinese_game_name 读到的是 get_game_names 写入的元组，取中文名
    expect(await client.getChineseGameName('570')).toBe('刀塔 2')

    expect(requests).toHaveLength(2)
  })

  it('keeps the fallback for the language whose lookup failed, and caches that pair', async () => {
    const zhOnly = createClient([
      details('570', '刀塔 2'),
      { error: new HttpError('network', 'boom') },
      details('570', 'Later'),
      details('570', 'Later'),
    ])
    expect(await zhOnly.client.getGameNames('570', 'fallback')).toEqual(['刀塔 2', 'fallback'])
    // 失败的结果同样进缓存（与原实现一致）
    expect(await zhOnly.client.getGameNames('570', 'fallback')).toEqual(['刀塔 2', 'fallback'])
    expect(zhOnly.requests).toHaveLength(2)

    const zhFails = createClient([{ error: new HttpError('timeout', '请求超时') }, details('570', 'Later'), details('570', 'Later')])
    expect(await zhFails.client.getGameNames('570', 'fallback')).toEqual(['fallback', 'fallback'])
    expect(zhFails.requests).toHaveLength(1)
  })

  it('exposes a name cached by getChineseGameName as [name, name]', async () => {
    const { client, requests } = createClient([
      details('570', null),
      details('570', 'English Only'),
      details('570', 'Never requested'),
      details('570', 'Never requested'),
    ])

    expect(await client.getChineseGameName('570')).toBe('English Only')
    expect(await client.getGameNames('570')).toEqual(['English Only', 'English Only'])
    expect(requests).toHaveLength(2)
  })

  it('falls back to 未知游戏 without a fallback name', async () => {
    const { client, requests } = createClient([
      details('570', null),
      details('570', null),
      details('570', null),
      details('570', null),
    ])

    expect(await client.getGameNames(570)).toEqual(['未知游戏', '未知游戏'])
    expect(await client.getGameNames(null)).toEqual(['未知游戏', '未知游戏'])
    expect(await client.getChineseGameName('')).toBe('未知游戏')
    expect(requests).toHaveLength(2)
  })
})

describe('getGameOnlineCount', () => {
  it('reads response.player_count and returns null otherwise', async () => {
    const { client, requests, lines } = createClient([
      { body: { response: { player_count: 123456 } } },
      { body: { response: {} } },
      { status: 500, body: '' },
      { body: 'not json' },
    ])

    expect(await client.getGameOnlineCount('570')).toBe(123456)
    expect(await client.getGameOnlineCount('570')).toBeNull()
    expect(await client.getGameOnlineCount('570')).toBeNull()
    expect(await client.getGameOnlineCount('570')).toBeNull()
    expect(await client.getGameOnlineCount(null)).toBeNull()

    expect(new URL(requests[0]!.url).pathname).toBe('/ISteamUserStats/GetNumberOfCurrentPlayers/v1/')
    expect(paramsOf(requests[0]!).get('appid')).toBe('570')
    expect(lines).toEqual([expect.stringMatching(/^warn \| 获取在线人数失败: .+ \(gameid=570\)$/)])
  })
})

describe('normalizeBaseUrl', () => {
  it('falls back to the default for empty values and strips trailing slashes', () => {
    expect(normalizeBaseUrl('', 'https://api.steampowered.com')).toBe('https://api.steampowered.com')
    expect(normalizeBaseUrl(null, 'https://api.steampowered.com')).toBe('https://api.steampowered.com')
    expect(normalizeBaseUrl(undefined, 'https://api.steampowered.com')).toBe('https://api.steampowered.com')
    expect(normalizeBaseUrl('https://mirror.example.com/steam///', 'x')).toBe('https://mirror.example.com/steam')
    expect(normalizeBaseUrl('https://mirror.example.com', 'x')).toBe('https://mirror.example.com')
  })

  it('is applied by the client constructor', () => {
    const { transport } = createScriptedTransport()
    const { clock } = createFakeClock()
    const { logger } = createCapturingLogger()
    const client = new SteamClient({
      transport,
      clock,
      logger,
      apiKey: 'k',
      apiBaseUrl: 'https://api.example.com//',
      storeBaseUrl: 'https://store.example.com/',
    })
    expect((client as unknown as { apiBaseUrl: string }).apiBaseUrl).toBe('https://api.example.com')
    expect((client as unknown as { storeBaseUrl: string }).storeBaseUrl).toBe('https://store.example.com')
  })
})
