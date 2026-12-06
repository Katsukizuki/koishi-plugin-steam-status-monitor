import { describe, expect, it } from 'vitest'
import { resolveConfig } from '../../src/config.js'
import type { Config } from '../../src/config.js'
import { SettingsOverrideService } from '../../src/application/configuration/settingsOverride.js'
import type { SettingsOverrideStore } from '../../src/application/configuration/settingsOverride.js'
import {
  RuntimeSettingsService,
  parseSmartPollIntervals,
} from '../../src/application/configuration/runtimeSettings.js'

class MemorySettingsOverrideStore implements SettingsOverrideStore {
  data: Map<string, unknown>
  saves = 0

  constructor(initial: ReadonlyMap<string, unknown> = new Map()) {
    this.data = new Map(initial)
  }

  async load(): Promise<ReadonlyMap<string, unknown>> {
    return new Map(this.data)
  }

  async save(settings: ReadonlyMap<string, unknown>): Promise<void> {
    this.data = new Map(settings)
    this.saves += 1
  }
}

function createService(base: Partial<Config> = {}, initial: ReadonlyMap<string, unknown> = new Map()) {
  const store = new MemorySettingsOverrideStore(initial)
  const overrides = new SettingsOverrideService(store)
  const service = new RuntimeSettingsService({ base: () => resolveConfig(base), overrides })
  return { service, overrides, store }
}

describe('RuntimeConfigTests (ported from test_runtime_config.py)', () => {
  it('test_parse_smart_poll_intervals', () => {
    expect(parseSmartPollIntervals('1, 2,3')).toEqual([1, 2, 3])
    expect(parseSmartPollIntervals([1, 2, 3])).toEqual([1, 2, 3])
    expect(parseSmartPollIntervals('1,nope')).toBeNull()
  })

  it('test_apply_runtime_config_sets_runtime_fields', async () => {
    const { service, overrides } = createService({
      steamApiKey: 'KEY',
      smartPollIntervals: '1,2,3',
      rankPushHour: 9,
      rankPushMinute: 15,
      enableProxy: false,
    }, new Map([['fixedPollInterval', 600]]))
    await overrides.load()
    const settings = service.settings()
    expect(settings.steamApiKey).toBe('KEY')
    expect(parseSmartPollIntervals(settings.smartPollIntervals)).toEqual([1, 2, 3])
    expect(settings.fixedPollInterval).toBe(600)
    expect(settings.rankPushHour).toBe(9)
    expect(settings.rankPushMinute).toBe(15)
    expect(settings.enableProxy).toBe(false)
  })

  it('test_apply_runtime_config_keeps_quiet_hours', () => {
    const { service } = createService({ notifyQuietHours: '23,8' })
    expect(service.settings().notifyQuietHours).toBe('23,8')
  })

  it('test_apply_hot_update_parses_intervals_and_ints', async () => {
    const { service, store } = createService({ smartPollIntervals: '1,3,5', fixedPollInterval: 0, steamApiKey: 'K' })
    const intervals = await service.applyHotUpdate('smart_poll_intervals', '2,4,6')
    expect(intervals.ok).toBe(true)
    expect(parseSmartPollIntervals(service.settings().smartPollIntervals)).toEqual([2, 4, 6])
    expect(service.settings().smartPollIntervals).toBe('2,4,6')
    expect(intervals.message).toContain('已设置')

    const fixed = await service.applyHotUpdate('fixed_poll_interval', '600')
    expect(fixed.ok).toBe(true)
    expect(service.settings().fixedPollInterval).toBe(600)
    expect(store.saves).toBe(2)

    const missing = await service.applyHotUpdate('missing', '1')
    expect(missing.ok).toBe(false)
    expect(missing.message).toContain('无效参数')
  })

  it('test_apply_hot_update_owned_style_string', async () => {
    const { service } = createService({ steamApiKey: 'K' })
    const result = await service.applyHotUpdate('owned_games_notify_style', 'compact')
    expect(result.ok).toBe(true)
    expect(service.settings().ownedGamesNotifyStyle).toBe('compact')
    expect(typeof service.settings().ownedGamesNotifyStyle).toBe('string')
    expect(result.message).toContain('已设置')
  })

  it('test_apply_hot_update_owned_compact_ints', async () => {
    const { service } = createService({ steamApiKey: 'K' })
    const result = await service.applyHotUpdate('owned_games_compact_page_size', '12')
    expect(result.ok).toBe(true)
    expect(service.settings().ownedGamesCompactPageSize).toBe(12)
  })

  it('test_apply_hot_update_owned_compact_non_int_rejected', async () => {
    const { service, overrides } = createService({ steamApiKey: 'K' })
    const result = await service.applyHotUpdate('owned_games_compact_max_pages', 'abc')
    expect(result.ok).toBe(false)
    expect(result.message).toContain('类型错误')
    expect(overrides.has('ownedGamesCompactMaxPages')).toBe(false)
  })

  it('test_presence_bool_missing_key_is_allowed', async () => {
    const { service } = createService()
    const result = await service.applyHotUpdate('enable_user_online_notify', 'true')
    expect(result.ok).toBe(true)
    expect(service.settings().enableUserOnlineNotify).toBe(true)
  })

  it.each(['false', '0', 'off', 'no', '关闭'])('test_bool_false_words_%s', async (word) => {
    const { service } = createService()
    const result = await service.applyHotUpdate('notify_send_image', word)
    expect(result.ok).toBe(true)
    expect(service.settings().notifySendImage).toBe(false)
  })

  it('test_invalid_bool_rejected', async () => {
    const { service, overrides } = createService()
    const result = await service.applyHotUpdate('notify_send_text', 'abc')
    expect(result.ok).toBe(false)
    expect(result.message).toContain('类型错误')
    expect(overrides.has('notifySendText')).toBe(false)
  })

  it('test_existing_true_value_still_switches_off', async () => {
    const { service } = createService({ enableUserOfflineNotify: true })
    const result = await service.applyHotUpdate('enable_user_offline_notify', 'false')
    expect(result.ok).toBe(true)
    expect(service.settings().enableUserOfflineNotify).toBe(false)
  })

  it('accepts camelCase keys and canonicalizes enum case', async () => {
    const { service } = createService()
    expect((await service.applyHotUpdate('ownedGamesNotifyStyle', 'COMPACT')).ok).toBe(true)
    expect(service.settings().ownedGamesNotifyStyle).toBe('compact')
  })

  it('rejects out-of-range numeric settings without writing', async () => {
    const { service, store } = createService()
    const result = await service.applyHotUpdate('owned_games_max_per_notify', '21')
    expect(result.ok).toBe(false)
    expect(result.message).toContain('不能大于')
    expect(store.saves).toBe(0)
  })

  it('config output masks every secret and shows effective overrides', async () => {
    const { service } = createService({
      steamApiKey: 'STEAM-SECRET',
      sgdbApiKey: 'SGDB-SECRET',
      itadApiKey: 'ITAD-SECRET',
      fixedPollInterval: 10,
    })
    await service.applyHotUpdate('fixed_poll_interval', '600')
    const text = service.formatConfig()
    expect(text).toContain('steam_api_key: ****** (已隐藏)')
    expect(text).toContain('sgdb_api_key: ****** (已隐藏)')
    expect(text).toContain('itad_api_key: ****** (已隐藏)')
    expect(text).not.toContain('STEAM-SECRET')
    expect(text).not.toContain('SGDB-SECRET')
    expect(text).not.toContain('ITAD-SECRET')
    expect(text).toContain('fixed_poll_interval: 600')
  })

  it('settings override service loads and saves whole snapshots', async () => {
    const store = new MemorySettingsOverrideStore(new Map([['retryTimes', 4]]))
    const service = new SettingsOverrideService(store)
    await service.load()
    expect(service.entries()).toEqual([['retryTimes', 4]])
    await service.set('fixedPollInterval', 600)
    expect(store.data).toEqual(new Map([['retryTimes', 4], ['fixedPollInterval', 600]]))
    expect(store.saves).toBe(1)
  })

  it('serializes concurrent writes without losing keys', async () => {
    const store = new MemorySettingsOverrideStore()
    const overrides = new SettingsOverrideService(store)
    await Promise.all([
      overrides.set('fixedPollInterval', 600),
      overrides.set('notifySendText', false),
      overrides.set('notifyQuietHours', '23,8'),
    ])
    await overrides.whenIdle()
    expect(store.data).toEqual(new Map<string, unknown>([
      ['fixedPollInterval', 600], ['notifySendText', false], ['notifyQuietHours', '23,8'],
    ]))
  })

  it('keeps memory unchanged when persistence fails', async () => {
    const store: SettingsOverrideStore = {
      load: async () => new Map(),
      save: async () => { throw new Error('disk full') },
    }
    const overrides = new SettingsOverrideService(store)
    await expect(overrides.set('fixedPollInterval', 600)).rejects.toThrow('disk full')
    expect(overrides.has('fixedPollInterval')).toBe(false)
  })
})
