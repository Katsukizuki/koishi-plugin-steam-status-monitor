import { describe, expect, it } from 'vitest'
import {
  COMMAND_CATALOG,
  checkCommandPermission,
  findCommand,
  listCommands,
  parseCommand,
  usageFor,
} from '../../src/application/commands/commandCatalog.js'

describe('commandCatalog (ported from AstrBot command registrations)', () => {
  it('contains exactly 35 host-independent commands', () => {
    expect(COMMAND_CATALOG).toHaveLength(35)
    expect(new Set(COMMAND_CATALOG.map((item) => item.key)).size).toBe(35)
    expect(new Set(COMMAND_CATALOG.map((item) => item.name.toLowerCase())).size).toBe(35)
  })

  it('classifies 24 admin and 11 member commands', () => {
    expect(listCommands('admin')).toHaveLength(24)
    expect(listCommands('member')).toHaveLength(11)
  })

  it('keeps QQ official panel commands outside the application catalog', () => {
    expect(COMMAND_CATALOG.some((item) => item.name.includes('qq菜单'))).toBe(false)
  })

  it('resolves case-insensitive BL and achievement blacklist aliases', () => {
    expect(findCommand('/steam bl 730')).toMatchObject({
      command: { key: 'steamBlacklist' },
      invokedAs: 'steam bl',
      rawArgs: '730',
    })
    for (const alias of ['achievement_blacklist', 'achievement_bl', 'achbl', 'ABL', 'abl']) {
      expect(findCommand(`/steam ${alias} list text`)?.command.key).toBe('steamAchievementBlacklist')
    }
  })

  it('prefers an exact canonical command over alias metadata', () => {
    expect(findCommand('/在干嘛 @123456789')).toMatchObject({
      command: { key: 'zaiGanMa' },
      rawArgs: '@123456789',
    })
    expect(COMMAND_CATALOG.find((item) => item.key === 'steamWho')?.aliases).toContain('在干嘛')
  })

  it('accepts reference command prefixes and repeated whitespace', () => {
    expect(findCommand('.steam   price   Elden Ring')).toMatchObject({
      command: { key: 'steamPrice' },
      rawArgs: 'Elden Ring',
    })
    expect(findCommand('／steam list')).toMatchObject({ command: { key: 'steamList' } })
  })

  it('parses rest arguments without dropping price keywords', () => {
    const result = parseCommand('/steam price Elden Ring Deluxe')
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.args.query).toBe('Elden Ring Deluxe')
  })

  it('preserves internal whitespace in raw query arguments', () => {
    const result = parseCommand('/steam price Elden  Ring')
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.args.query).toBe('Elden  Ring')
  })

  it('parses set values containing spaces', () => {
    const result = parseCommand('/steam set game_filter_ids 730, 431960')
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.args).toEqual({ key: 'game_filter_ids', value: '730, 431960' })
  })

  it('applies optional defaults and typed arguments', () => {
    const result = parseCommand('/steam test_game_end_render 76561198099315021 730')
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.args).toMatchObject({ gameid: 730, durationMin: 120, endTime: '', tipText: '' })
  })

  it('rejects invalid integers and AppIDs with usage', () => {
    const integer = parseCommand('/steam test_achievement_render sid 730 nope')
    expect(integer).toMatchObject({ ok: false, code: 'invalid_arguments' })
    if (!integer.ok) expect(integer.usage).toContain('/steam test_achievement_render')

    const appid = parseCommand('/steam game abc')
    expect(appid).toMatchObject({ ok: false, code: 'invalid_arguments' })
  })

  it('rejects missing required and excess arguments', () => {
    expect(parseCommand('/steam game')).toMatchObject({ ok: false, code: 'invalid_arguments' })
    expect(parseCommand('/steam list unexpected')).toMatchObject({ ok: false, code: 'invalid_arguments' })
  })

  it('returns structured unknown-command results', () => {
    expect(parseCommand('/steam does_not_exist')).toEqual({
      ok: false,
      code: 'unknown_command',
      message: '未知命令。',
    })
  })

  it('generates usage for every command', () => {
    for (const definition of COMMAND_CATALOG) {
      expect(usageFor(definition)).toContain(`/${definition.name}`)
    }
  })

  it('checks admin and member authority thresholds as pure functions', () => {
    const admin = COMMAND_CATALOG.find((item) => item.key === 'steamOn')!
    const member = COMMAND_CATALOG.find((item) => item.key === 'steamList')!
    expect(checkCommandPermission(admin, { authority: 2, adminAuthority: 3, memberAuthority: 1 })).toEqual({
      allowed: false,
      requiredAuthority: 3,
      actualAuthority: 2,
    })
    expect(checkCommandPermission(admin, { authority: 3, adminAuthority: 3, memberAuthority: 1 }).allowed).toBe(true)
    expect(checkCommandPermission(member, { authority: 1, adminAuthority: 3, memberAuthority: 1 }).allowed).toBe(true)
    expect(checkCommandPermission(member, { authority: 0, adminAuthority: 3, memberAuthority: 1 }).allowed).toBe(false)
  })
})
