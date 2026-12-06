import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  CONFIG_FIELDS,
  DEFAULT_CONFIG,
  HOT_SETTABLE_KEYS,
  RELOAD_REQUIRED_KEYS,
  SECRET_KEYS,
  isHotSettableKey,
  resolveConfig,
  toSnakeCase,
} from '../src/config.js'
import type { ConfigKey } from '../src/config.js'

/** 原插件 v4.13.3 的配置 Schema，用来核对本移植的键名与默认值没有抄错。 */
const ORIGINAL_SCHEMA = fileURLToPath(
  new URL('../reference/astrbot-v4.13.3/_conf_schema.json', import.meta.url),
)

/** QQ 官方机器人 / 指令面板相关键不再提供。 */
const isDroppedKey = (key: string) => key.startsWith('qq_official_') || key.startsWith('qq_menu_')

const snakeToCamel = (key: string) => key.replace(/_([a-z0-9])/g, (_, char: string) => char.toUpperCase())

const ALL_KEYS = Object.keys(DEFAULT_CONFIG) as ConfigKey[]

describe('config key set', () => {
  it('defines metadata for exactly the keys of DEFAULT_CONFIG', () => {
    expect(Object.keys(CONFIG_FIELDS).sort()).toEqual([...ALL_KEYS].sort())
    // 51 个移植键 + adminAuthority / memberAuthority
    expect(ALL_KEYS).toHaveLength(53)
  })

  it('partitions every key into hot-settable, secret or reload-required', () => {
    const disjoint = (a: readonly ConfigKey[], b: readonly ConfigKey[]) => a.every((key) => !b.includes(key))
    expect(disjoint(HOT_SETTABLE_KEYS, SECRET_KEYS)).toBe(true)
    expect(disjoint(HOT_SETTABLE_KEYS, RELOAD_REQUIRED_KEYS)).toBe(true)
    expect(disjoint(SECRET_KEYS, RELOAD_REQUIRED_KEYS)).toBe(true)
    const union = new Set<ConfigKey>([...HOT_SETTABLE_KEYS, ...SECRET_KEYS, ...RELOAD_REQUIRED_KEYS])
    expect([...union].sort()).toEqual([...ALL_KEYS].sort())
  })

  it('marks the three API keys as secrets', () => {
    expect([...SECRET_KEYS].sort()).toEqual(['itadApiKey', 'sgdbApiKey', 'steamApiKey'])
  })

  it('keeps every numeric default inside its declared range', () => {
    for (const key of ALL_KEYS) {
      const meta = CONFIG_FIELDS[key]
      const value = DEFAULT_CONFIG[key]
      if (meta.kind === 'number') {
        expect(Number.isInteger(value), key).toBe(true)
        expect(value as number, key).toBeGreaterThanOrEqual(meta.min ?? 0)
        if (meta.max !== undefined) expect(value as number, key).toBeLessThanOrEqual(meta.max)
      }
    }
  })

  it('only exposes hot-settable keys as enum values', () => {
    expect(isHotSettableKey('gameFilterMode')).toBe(true)
    expect(isHotSettableKey('steamApiKey')).toBe(false)
    expect(isHotSettableKey('enableProxy')).toBe(false)
    expect(isHotSettableKey('maxGroupSize')).toBe(false)
  })
})

describe('resolveConfig', () => {
  it('returns the defaults when nothing is given', () => {
    expect(resolveConfig()).toEqual(DEFAULT_CONFIG)
    expect(resolveConfig(null)).toEqual(DEFAULT_CONFIG)
    expect(resolveConfig({})).toEqual(DEFAULT_CONFIG)
  })

  it('applies overrides and falls back for undefined values', () => {
    const resolved = resolveConfig({ maxGroupSize: 50, notifyQuietHours: '23,8', rankPushHour: undefined })
    expect(resolved.maxGroupSize).toBe(50)
    expect(resolved.notifyQuietHours).toBe('23,8')
    expect(resolved.rankPushHour).toBe(DEFAULT_CONFIG.rankPushHour)
  })

  it('does not mutate the defaults object', () => {
    const before = { ...DEFAULT_CONFIG }
    resolveConfig({ maxGroupSize: 1 })
    expect(DEFAULT_CONFIG).toEqual(before)
  })
})

describe('toSnakeCase', () => {
  it('restores the original AstrBot key spelling', () => {
    expect(toSnakeCase('steamApiKey')).toBe('steam_api_key')
    expect(toSnakeCase('ownedGamesMaxPerNotify')).toBe('owned_games_max_per_notify')
    expect(toSnakeCase('itadApiBase')).toBe('itad_api_base')
  })
})

describe.skipIf(!existsSync(ORIGINAL_SCHEMA))('against the original _conf_schema.json (v4.13.3)', () => {
  const original = JSON.parse(readFileSync(ORIGINAL_SCHEMA, 'utf8')) as Record<
    string,
    { default?: unknown; options?: string[]; enum?: string[]; type?: string }
  >
  const portedKeys = Object.keys(original).filter((key) => !isDroppedKey(key))

  it('ports every non-QQ key under its camelCase name', () => {
    expect(portedKeys).toHaveLength(51)
    for (const key of portedKeys) {
      expect(DEFAULT_CONFIG, key).toHaveProperty(snakeToCamel(key))
    }
  })

  it('keeps the original defaults', () => {
    for (const key of portedKeys) {
      expect(DEFAULT_CONFIG[snakeToCamel(key) as ConfigKey], key).toEqual(original[key]?.default ?? '')
    }
  })

  it('keeps the original option lists and their order', () => {
    for (const key of portedKeys) {
      const options = original[key]?.options ?? original[key]?.enum
      if (!options) continue
      expect(CONFIG_FIELDS[snakeToCamel(key) as ConfigKey].options, key).toEqual(options)
    }
  })
})
