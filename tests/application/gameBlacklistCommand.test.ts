import { describe, expect, it } from 'vitest'
import { executeGameBlacklistCommand } from '../../src/application/commands/gameBlacklist.js'
import type { GameBlacklistStore, GameFilterSettings } from '../../src/application/commands/gameBlacklist.js'

class MemoryGameBlacklistStore implements GameBlacklistStore {
  settings: GameFilterSettings
  saves = 0

  constructor(mode: unknown, ids: unknown) {
    this.settings = { gameFilterMode: mode, gameFilterIds: ids }
  }

  read(): GameFilterSettings {
    return { ...this.settings }
  }

  write(settings: GameFilterSettings): void {
    this.settings = { ...settings }
    this.saves += 1
  }
}

describe('BlacklistCommandTests (ported from test_blacklist_command.py)', () => {
  it('test_add_from_all_mode_switches_and_saves_once', async () => {
    const store = new MemoryGameBlacklistStore('全部游戏', '')
    const message = await executeGameBlacklistCommand(store, '730，431960 570')
    expect(store.settings).toEqual({ gameFilterMode: '黑名单', gameFilterIds: '730,431960,570' })
    expect(store.saves).toBe(1)
    expect(message).toContain('已自动切换过滤模式')
  })

  it('test_add_from_whitelist_warns_about_side_effect', async () => {
    const store = new MemoryGameBlacklistStore('白名单', '570')
    const message = await executeGameBlacklistCommand(store, '730')
    expect(store.settings.gameFilterIds).toBe('570,730')
    expect(message).toContain('原白名单不再生效')
  })

  it('test_three_space_separated_ids_are_not_dropped', async () => {
    const store = new MemoryGameBlacklistStore('黑名单', '')
    await executeGameBlacklistCommand(store, '730 431960 570')
    expect(store.settings.gameFilterIds).toBe('730,431960,570')
  })

  it('test_duplicate_still_forces_mode_without_second_save', async () => {
    const store = new MemoryGameBlacklistStore('全部游戏', '730')
    const message = await executeGameBlacklistCommand(store, '0730')
    expect(store.settings.gameFilterIds).toBe('730')
    expect(store.settings.gameFilterMode).toBe('黑名单')
    expect(store.saves).toBe(1)
    expect(message).toContain('已在黑名单中')
  })

  it('test_invalid_token_rejects_whole_command', async () => {
    const store = new MemoryGameBlacklistStore('黑名单', '730')
    const message = await executeGameBlacklistCommand(store, '730,abc')
    expect(store.settings.gameFilterIds).toBe('730')
    expect(store.saves).toBe(0)
    expect(message).toContain('无法识别为 AppID')
  })

  it('test_steamid64_gets_specific_hint', async () => {
    const store = new MemoryGameBlacklistStore('黑名单', '')
    const message = await executeGameBlacklistCommand(store, '76561198099315021')
    expect(message).toContain('SteamID64')
    expect(store.saves).toBe(0)
  })

  it('test_list_shows_mode_and_ids', async () => {
    const store = new MemoryGameBlacklistStore('黑名单', '730,431960')
    const message = await executeGameBlacklistCommand(store, 'list')
    expect(message).toContain('游戏过滤模式：黑名单')
    expect(message).toContain('730, 431960')
  })

  it('test_list_in_other_mode_hints_auto_switch', async () => {
    const store = new MemoryGameBlacklistStore('白名单', '730')
    const message = await executeGameBlacklistCommand(store, '')
    expect(message).toContain('当前不是黑名单模式')
  })

  it('test_delete_existing_saves_once', async () => {
    const store = new MemoryGameBlacklistStore('黑名单', '730,431960')
    const message = await executeGameBlacklistCommand(store, 'del 730')
    expect(store.settings.gameFilterIds).toBe('431960')
    expect(store.saves).toBe(1)
    expect(message).toContain('已从黑名单删除')
  })

  it('test_delete_missing_does_not_write', async () => {
    const store = new MemoryGameBlacklistStore('黑名单', '730')
    const message = await executeGameBlacklistCommand(store, 'del 999')
    expect(store.saves).toBe(0)
    expect(message).toContain('不在黑名单中')
  })

  it('test_delete_without_ids_shows_usage', async () => {
    const store = new MemoryGameBlacklistStore('黑名单', '730')
    const message = await executeGameBlacklistCommand(store, 'del')
    expect(message).toContain('用法：/steam BL del')
    expect(store.saves).toBe(0)
  })
})
