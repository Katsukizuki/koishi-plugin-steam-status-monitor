import { mkdtemp, mkdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG, type Config } from '../../src/config.js'
import { ItadGame } from '../../src/infrastructure/itad/client.js'
import { silentLogger } from '../../src/infrastructure/logging/logger.js'
import { systemClock } from '../../src/application/ports/clock.js'
import { MonitorState } from '../../src/application/state/monitorState.js'
import { PriceCandidateCache } from '../../src/application/price/candidates.js'
import { COMMAND_CATALOG, parseCommand } from '../../src/application/commands/commandCatalog.js'
import {
  COMMAND_HANDLERS,
  commandHandlerKeys,
  executeCommandMessage,
  executePriceSelection,
} from '../../src/application/commands/commandHandlers.js'
import type { CommandDeps } from '../../src/application/commands/commandTypes.js'
import * as renderers from '../../src/application/commands/commandRenderers.js'

vi.mock('../../src/application/commands/commandRenderers.js', () => ({
  renderPlayerList: vi.fn(async () => Buffer.from('players')),
  renderPriceCard: vi.fn(async () => Buffer.from('price')),
  renderStartCard: vi.fn(async () => Buffer.from('start')),
  renderEndCard: vi.fn(async () => Buffer.from('end')),
  renderOwnedCard: vi.fn(async () => Buffer.from('owned')),
  renderAchievement: vi.fn(async () => Buffer.from('achievement')),
}))

const context = { groupId: '123', senderId: '456', sessionKey: 'session' }
const steamId = '76561198000000001'

function createDeps() {
  const config: Config = { ...DEFAULT_CONFIG, steamApiKey: 'key', gameFilterMode: '全部游戏', gameFilterIds: '' }
  const state = new MonitorState()
  const admin = {
    addPlayers: vi.fn(async () => ({ added: [steamId], started: true, message: 'added' })),
    removePlayer: vi.fn(async () => ({ changed: true, message: 'removed primary monitor and all push routes' })),
    addPushRoute: vi.fn(async () => ({ changed: true, message: 'push added' })),
    removePushRoute: vi.fn(async () => ({ changed: true, message: 'push removed' })),
    removeGroup: vi.fn(async () => ({ changed: true, message: 'group removed' })),
    clearAllIds: vi.fn(async () => ({ changed: true, message: 'all removed' })),
  }
  const control = {
    start: vi.fn(async () => ({ ok: true, code: 'started', message: 'started' })),
    stop: vi.fn(async () => ({ ok: true, code: 'stopped', message: 'stopped' })),
    setAchievement: vi.fn(async (_group: string, enabled: boolean) => ({ ok: true, code: 'achievement', message: enabled ? 'achievement on' : 'achievement off' })),
  }
  const persistence = {
    saveSwitches: vi.fn(async () => {}),
    saveNotifyTargets: vi.fn(async () => {}),
    savePersistentData: vi.fn(async () => {}),
    saveSettings: vi.fn(async () => {}),
  }
  const playerStatus = {
    steamIdsForGroup: vi.fn(() => ({ direct: [steamId], push: [], combined: [steamId] })),
    primaryGroupOf: vi.fn(() => '123'),
    buildRow: vi.fn(async (sid: string) => ({ sid, name: 'Player', status: 'online', avatarUrl: '', game: '', gameid: '', playStr: '', lastlogoff: null })),
    buildGroupRows: vi.fn(async () => [{ sid: steamId, name: 'Player', status: 'online', avatarUrl: '', game: '', gameid: '', playStr: '', lastlogoff: null, groupId: '123' }]),
    buildAllRows: vi.fn(async () => [{ sid: steamId, name: 'Player', status: 'online', avatarUrl: '', game: '', gameid: '', playStr: '', lastlogoff: null, groupId: '123' }]),
  }
  const rank = {
    renderAggregated: vi.fn(async () => Buffer.from('rank')),
    configurePush: vi.fn(async () => ({ message: 'rank configured', shouldPush: false })),
    pushDaily: vi.fn(async () => {}),
  }
  const price = {
    resolveGames: vi.fn(async () => ({ games: [] as ItadGame[], status: 'EMPTY', provider: '', retryable: false, used_fallback: false })),
    buildCard: vi.fn(async (game: ItadGame) => ({
      game,
      summary: {}, regionPrices: {}, detail: {}, reviews: null,
      historyLow: { value: null, currency: '', cut: null, source: 'none' },
      currentPrice: { value: null, regular: null, currency: '', cut: 0, source: 'none', requestedRegion: '', actualRegion: '', isFallback: false },
      cardData: { name: game.title }, storeUrl: 'https://store.steampowered.com/app/1/', storeMessage: 'https://store.steampowered.com/app/1/', locked: false,
    })),
    buildStoreCard: vi.fn(async () => ({ detail: { name: 'Game' }, cardData: { name: 'Game' }, summary: {}, regionPrices: {}, currentPrice: {}, historyLow: {}, storeMessage: 'store' })),
  }
  const steam = {
    resolveSteamInput: vi.fn(async (raw: string) => raw),
    fetchPlayerStatus: vi.fn(async () => ({ name: 'Steam Name', gameid: null, lastlogoff: null, gameextrainfo: null, personastate: 1, avatarfull: null, avatar: null })),
    fetchPlayerStatusesBatch: vi.fn(async () => new Map()),
    fetchPlayerSummary: vi.fn(async () => ({ steamid: steamId, personaname: 'Steam Name', personastate: 1, avatarfull: 'https://example.test/avatar.jpg' })),
    fetchOwnedGames: vi.fn(async () => [{ appid: 1, name: 'One' }, { appid: 2, name: 'Two' }]),
    getChineseGameName: vi.fn(async () => '游戏名'),
    getGameNames: vi.fn(async () => ['游戏名', 'Game Name']),
    getGameOnlineCount: vi.fn(async () => 100),
  }
  const settings = {
    settings: vi.fn(() => config),
    formatConfig: vi.fn(() => 'current config'),
    applyHotUpdate: vi.fn(async (key: string, value: string) => {
      ;(config as unknown as Record<string, unknown>)[key] = value
      return { ok: true, key, value, message: `set ${key}=${value}` }
    }),
  }
  const deps = {
    runtime: { state, admin, control, sessions: { load: vi.fn() }, persistence },
    views: { playerStatus, rank },
    price,
    priceCandidates: new PriceCandidateCache(() => 100),
    steam,
    resources: { dataDir: '/unused', logger: silentLogger },
    media: {
      getAvatarPath: vi.fn(async () => null),
      resolveAvatarFrame: vi.fn(async () => null),
      getCoverPath: vi.fn(async () => null),
      getHorizontalCoverPath: vi.fn(async () => null),
    },
    clock: systemClock,
    logger: silentLogger,
    settings,
    startOwnedLoop: vi.fn(async () => {}),
  } as unknown as CommandDeps
  return { deps, config, state, admin, control, persistence, playerStatus, rank, price, steam, settings }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('command handler catalog coverage', () => {
  it('has exactly one executor for every catalog command', () => {
    expect(COMMAND_CATALOG).toHaveLength(35)
    expect([...commandHandlerKeys()].sort()).toEqual(COMMAND_CATALOG.map((item) => item.key).sort())
    expect(Object.keys(COMMAND_HANDLERS)).toHaveLength(35)
  })

  it('generates help from the complete catalog', async () => {
    const { deps } = createDeps()
    const result = await executeCommandMessage(deps, '/steam help', context)
    expect(result.kind).toBe('text')
    if (result.kind !== 'text') return
    for (const definition of COMMAND_CATALOG) expect(result.text).toContain(`/${definition.name}`)
  })
})

describe('monitor and configuration commands', () => {
  it('executes start, stop, and achievement switches through the runtime', async () => {
    const { deps, control } = createDeps()
    expect(await executeCommandMessage(deps, '/steam on', context)).toEqual({ kind: 'text', text: 'started' })
    expect(await executeCommandMessage(deps, '/steam off', context)).toEqual({ kind: 'text', text: 'stopped' })
    expect(await executeCommandMessage(deps, '/steam achievement_on', context)).toEqual({ kind: 'text', text: 'achievement on' })
    expect(await executeCommandMessage(deps, '/steam achievement_off', context)).toEqual({ kind: 'text', text: 'achievement off' })
    expect(control.start).toHaveBeenCalledWith('123', null)
    expect(control.setAchievement).toHaveBeenNthCalledWith(1, '123', true)
    expect(control.setAchievement).toHaveBeenNthCalledWith(2, '123', false)
  })

  it('formats config and applies hot updates', async () => {
    const { deps, settings } = createDeps()
    expect(await executeCommandMessage(deps, '/steam config', context)).toEqual({ kind: 'text', text: 'current config' })
    expect(await executeCommandMessage(deps, '/steam set fixedPollInterval 42', context)).toEqual({ kind: 'text', text: 'set fixedPollInterval=42' })
    expect(settings.applyHotUpdate).toHaveBeenCalledWith('fixedPollInterval', '42')
    await executeCommandMessage(deps, '/steam set enableOwnedGamesNotify true', context)
    expect(deps.startOwnedLoop).toHaveBeenCalledOnce()
  })

  it('adds multiple resolved ids with mention binding and nickname', async () => {
    const { deps, admin, steam } = createDeps()
    const second = '76561198000000002'
    steam.resolveSteamInput.mockImplementation(async (raw: string) => raw)
    await executeCommandMessage(deps, `/steam addid ${steamId},${second} @123456 主人`, context)
    expect(admin.addPlayers).toHaveBeenCalledWith('123', [steamId, second], {
      bindQq: '123456', bindNickname: '主人', notifyTarget: null,
    })
  })

  it('deletes from an explicit group', async () => {
    const { deps, admin } = createDeps()
    const result = await executeCommandMessage(deps, `/steam delid ${steamId} 999`, context)
    expect(result).toEqual({ kind: 'text', text: `已删除 SteamID ${steamId} 的主监控及全部路由分发` })
    expect(admin.removePlayer).toHaveBeenCalledWith('999', steamId)
  })

  it('manages the game blacklist through hot settings', async () => {
    const { deps, settings, config } = createDeps()
    const result = await executeCommandMessage(deps, '/steam BL 730,570', context)
    expect(result.kind).toBe('text')
    expect(settings.applyHotUpdate).toHaveBeenCalledWith('gameFilterMode', '黑名单')
    expect(config.gameFilterIds).toBe('730,570')
  })

  it('delegates achievement blacklist listing', async () => {
    const { deps } = createDeps()
    ;(deps as unknown as { achievementBlacklist: unknown }).achievementBlacklist = {
      store: { listEntries: () => [], remove: vi.fn(), clear: vi.fn(), updateNames: vi.fn() },
    }
    const result = await executeCommandMessage(deps, '/steam achievement_blacklist list text', context)
    expect(result).toEqual({ kind: 'text', text: expect.stringContaining('成就黑名单为空') })
  })

  it('resets transient runtime state while preserving the watchlist', async () => {
    const { deps, state, persistence } = createDeps()
    state.groupSteamIds.set('123', [steamId])
    state.groupLastStates.set('123', new Map([['x', {} as never]]))
    state.presenceOnlineSince.set(steamId, 1)
    const result = await executeCommandMessage(deps, '/steam rs', context)
    expect(result).toEqual({ kind: 'text', text: 'Steam状态监控插件已重置，所有状态已清空。' })
    expect(state.groupSteamIds.get('123')).toEqual([steamId])
    expect(state.groupLastStates.size).toBe(0)
    expect(state.presenceOnlineSince.size).toBe(0)
    expect(persistence.savePersistentData).toHaveBeenCalledWith(true)
  })
})

describe('price commands', () => {
  it('returns structured candidates and lets the host select one later', async () => {
    const { deps, price } = createDeps()
    const games = [new ItadGame('itad:1', 'One', '', '', 'one.jpg', '1'), new ItadGame('itad:2', 'Two', '', '', 'two.jpg', '2')]
    price.resolveGames.mockResolvedValue({ games, status: 'SUCCESS', provider: 'itad', retryable: false, used_fallback: false })
    const result = await executeCommandMessage(deps, '/steam price game', context)
    expect(result.kind).toBe('price_candidates')
    if (result.kind !== 'price_candidates') return
    expect(result.candidates.map((item) => item.title)).toEqual(['One', 'Two'])
    expect(result.query.games).toEqual(games)
    expect(price.buildCard).not.toHaveBeenCalled()

    const selected = await executePriceSelection(deps, context, 2)
    expect(selected).toEqual({ kind: 'image', data: Buffer.from('price'), mimeType: 'image/png' })
    expect(price.buildCard).toHaveBeenCalledWith(games[1])
    expect(deps.priceCandidates.get('session')).toBeNull()
  })

  it('does not overwrite a pending candidate query', async () => {
    const { deps, price } = createDeps()
    price.resolveGames.mockResolvedValue({
      games: [new ItadGame('1', 'One'), new ItadGame('2', 'Two')],
      status: 'SUCCESS', provider: 'itad', retryable: false, used_fallback: false,
    })
    await executeCommandMessage(deps, '/steam price game', context)
    const result = await executeCommandMessage(deps, '/steam price other', context)
    expect(result).toEqual({ kind: 'text', text: expect.stringContaining('已有未完成的查询') })
  })

  it('px builds only the first match', async () => {
    const { deps, price } = createDeps()
    const games = [new ItadGame('1', 'One'), new ItadGame('2', 'Two')]
    price.resolveGames.mockResolvedValue({ games, status: 'SUCCESS', provider: 'itad', retryable: false, used_fallback: false })
    const result = await executeCommandMessage(deps, '/steam px game', context)
    expect(result.kind).toBe('image')
    expect(price.buildCard).toHaveBeenCalledTimes(1)
    expect(price.buildCard).toHaveBeenCalledWith(games[0])
  })

  it('rejects invalid and expired selections with actionable text', async () => {
    const { deps, price } = createDeps()
    expect(await executePriceSelection(deps, context, 1)).toEqual({ kind: 'text', text: '没有待选择的候选，请重新查询游戏名。' })
    price.resolveGames.mockResolvedValue({
      games: [new ItadGame('1', 'One'), new ItadGame('2', 'Two')],
      status: 'SUCCESS', provider: 'itad', retryable: false, used_fallback: false,
    })
    await executeCommandMessage(deps, '/steam price game', context)
    expect(await executePriceSelection(deps, context, 9)).toEqual({ kind: 'text', text: '候选序号无效，请重新回复序号。' })
  })
})

describe('status, ranking, and query commands', () => {
  it('renders list and alllist text through the status view', async () => {
    const { deps, playerStatus } = createDeps()
    expect(await executeCommandMessage(deps, '/steam list', context)).toEqual({ kind: 'image', data: Buffer.from('players'), mimeType: 'image/png' })
    expect(playerStatus.buildGroupRows).toHaveBeenCalledWith('123')
    const all = await executeCommandMessage(deps, '/steam alllist text', context)
    expect(all.kind).toBe('text')
    if (all.kind === 'text') expect(all.text).toContain('Steam 全群玩家状态')
  })

  it('parses rank periods and executes rank_on test pushes', async () => {
    const { deps, rank } = createDeps()
    await executeCommandMessage(deps, '/steam rank week', context)
    expect(rank.renderAggregated).toHaveBeenCalledWith({ days: 7, periodLabel: '最近7天', groupId: '123' })
    await executeCommandMessage(deps, '/steam allrank 30', context)
    expect(rank.renderAggregated).toHaveBeenCalledWith({ days: 30, periodLabel: '最近30天', groupId: null })
    rank.configurePush.mockResolvedValue({ message: 'testing', shouldPush: true })
    expect(await executeCommandMessage(deps, '/steam rank_on test', context)).toEqual({ kind: 'text', text: 'testing' })
    expect(rank.pushDaily).toHaveBeenCalledOnce()
  })

  it('formats openbox fields and includes the avatar url', async () => {
    const { deps } = createDeps()
    const result = await executeCommandMessage(deps, `/steam openbox ${steamId}`, context)
    expect(result.kind, JSON.stringify(result)).toBe('elements')
    if (result.kind !== 'elements') return
    expect(result.elements[0]).toEqual({ type: 'text', text: expect.stringContaining('SteamID64: 76561198000000001') })
    expect(result.elements[1]).toEqual({ type: 'image_url', url: 'https://example.test/avatar.jpg' })
  })

  it('prefixes mention bindings with the sender platform', async () => {
    const { deps, admin, steam } = createDeps()
    steam.resolveSteamInput.mockImplementation(async (raw: string) => raw)
    await executeCommandMessage(deps, `/steam addid ${steamId} @123456 主人`, { ...context, senderPlatform: 'test' })
    expect(admin.addPlayers).toHaveBeenCalledWith('123', [steamId], {
      bindQq: 'test:123456', bindNickname: '主人', notifyTarget: null,
    })
  })

  it('resolves who from a QQ binding', async () => {
    const { deps, state } = createDeps()
    state.bindings.set('123456', { sid: steamId, nickname: 'Nick' })
    const result = await executeCommandMessage(deps, '/steamwho @123456', context)
    expect(result.kind).toBe('image')
    expect(deps.steam.fetchPlayerStatus).toHaveBeenCalledWith(steamId)
  })

  it('formats owned-game search results', async () => {
    const { deps, state } = createDeps()
    state.bindings.set('456', { sid: steamId, nickname: 'Nick' })
    ;(deps as unknown as { ownedGames: unknown }).ownedGames = {
      listForSender: vi.fn(async () => ({ steam_id: steamId, total_owned: 2, games: [{ appid: 1, name: 'One' }], matched: 1 })),
    }
    const result = await executeCommandMessage(deps, '/steam mygames one', context)
    expect(result).toEqual({ kind: 'text', text: expect.stringContaining('One（AppID 1）') })
  })

  it('guards and executes manual owned-game sync', async () => {
    const { deps, state } = createDeps()
    const syncGroupWithReport = vi.fn(async () => ({ players: 1, baselines: 0, added: 2, failed: 0 }))
    ;(deps as unknown as { ownedGames: unknown }).ownedGames = { syncGroupWithReport }
    expect(await executeCommandMessage(deps, '/steam syncgames', context)).toEqual({ kind: 'text', text: '本群尚未启动监控，请先使用 /steam on。' })
    state.groupSteamIds.set('123', [steamId])
    state.runningGroups.add('123')
    const result = await executeCommandMessage(deps, '/steam syncgames now', context)
    expect(result).toEqual({ kind: 'text', text: expect.stringContaining('新增 2') })
    expect(syncGroupWithReport).toHaveBeenCalledWith('123', true)
  })
})

describe('render test and maintenance commands', () => {
  it('wires all four render-test commands to their data and renderers', async () => {
    const { deps } = createDeps()
    ;(deps as unknown as { achievements: unknown }).achievements = {
      getPlayerAchievements: vi.fn(async () => new Set(['a1', 'a2'])),
      getAchievementDetails: vi.fn(async () => ({ a1: { name: 'A1', description: 'First', icon: null, iconGray: null, percent: 10 }, a2: { name: 'A2', description: 'Second', icon: null, iconGray: null, percent: 20 } })),
    }
    ;(deps as unknown as { ownedGames: unknown }).ownedGames = { players: new Map([[steamId, { ids: [1, 2] }]]) }
    expect((await executeCommandMessage(deps, `/steam test_achievement_render ${steamId} 730 1`, context)).kind).toBe('image')
    expect((await executeCommandMessage(deps, `/steam test_game_start_render ${steamId} 730`, context)).kind).toBe('image')
    const end = await executeCommandMessage(deps, `/steam test_game_end_render ${steamId} 730 60`, context)
    expect(end.kind).toBe('elements')
    expect((await executeCommandMessage(deps, `/steam test_owned_render ${steamId} 730 plain`, context)).kind).toBe('image')
    expect(renderers.renderAchievement).toHaveBeenCalledOnce()
    expect(renderers.renderStartCard).toHaveBeenCalledOnce()
    expect(renderers.renderEndCard).toHaveBeenCalledOnce()
    expect(renderers.renderOwnedCard).toHaveBeenCalledOnce()
  })

  it('executes font status, download, and clean actions', async () => {
    const { deps } = createDeps()
    const fonts = {
      formatStatusText: vi.fn(() => 'ready'),
      clean: vi.fn(() => 'cleaned'),
      downloadNow: vi.fn(async () => 'downloaded'),
    }
    ;(deps as unknown as { fonts: unknown }).fonts = fonts
    expect(await executeCommandMessage(deps, '/steam fonts', context)).toEqual({ kind: 'text', text: 'ready' })
    expect(await executeCommandMessage(deps, '/steam fonts download', context)).toEqual({ kind: 'text', text: 'downloaded' })
    expect(await executeCommandMessage(deps, '/steam fonts clean', context)).toEqual({ kind: 'text', text: 'cleaned' })
  })

  it('clears only existing image cache directories', async () => {
    const { deps } = createDeps()
    const dir = await mkdtemp(join(tmpdir(), 'steam-command-cache-'))
    try {
      ;(deps.resources as { dataDir: string }).dataDir = dir
      await mkdir(join(dir, 'avatars'))
      const result = await executeCommandMessage(deps, '/steam清除缓存', context)
      expect(result.kind).toBe('text')
      if (result.kind === 'text') expect(result.text).toContain(join(dir, 'avatars'))
      await expect(stat(join(dir, 'avatars'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('executes push-group and clear-group admin commands', async () => {
    const { deps, admin } = createDeps()
    expect(await executeCommandMessage(deps, `/steam push_group ${steamId}`, context)).toEqual({ kind: 'text', text: 'push added' })
    expect(await executeCommandMessage(deps, `/steam delpush_group ${steamId} 999`, context)).toEqual({ kind: 'text', text: 'push removed' })
    expect(admin.removePushRoute).toHaveBeenCalledWith('999', steamId, { explicitTarget: true })
    expect(await executeCommandMessage(deps, '/steam clear_groupids 123', context)).toEqual({ kind: 'text', text: 'group removed' })
    expect(await executeCommandMessage(deps, '/steam clear_allids', context)).toEqual({ kind: 'text', text: 'all removed' })
  })

  it('returns parse errors without executing a handler', async () => {
    const { deps, control } = createDeps()
    expect(await executeCommandMessage(deps, '/steam game not-an-appid', context)).toEqual({ kind: 'text', text: 'appid 应为有效 AppID' })
    expect(control.start).not.toHaveBeenCalled()
    expect(parseCommand('/steam on').ok).toBe(true)
  })
})
