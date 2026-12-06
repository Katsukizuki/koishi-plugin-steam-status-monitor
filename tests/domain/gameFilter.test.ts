import { describe, expect, it } from 'vitest'
import {
  addAppids,
  formatAppids,
  normalizeAppid,
  parseAppids,
  removeAppids,
  shouldSkipGame,
} from '../../src/domain/monitoring/gameFilter.js'

describe('shouldSkipGame (ported from test_game_filter.py)', () => {
  it('never skips in all mode', () => {
    expect(shouldSkipGame({ gameFilterMode: '全部游戏', gameFilterIds: '10' }, '10')).toBe(false)
    expect(shouldSkipGame({}, null)).toBe(false)
    expect(shouldSkipGame(undefined, '10')).toBe(false)
  })

  it('applies blacklist and whitelist', () => {
    const blacklist = { gameFilterMode: '黑名单', gameFilterIds: '10,20' }
    const whitelist = { gameFilterMode: '白名单', gameFilterIds: '10,20' }

    expect(shouldSkipGame(blacklist, '10')).toBe(true)
    expect(shouldSkipGame(blacklist, '30')).toBe(false)
    expect(shouldSkipGame(whitelist, '10')).toBe(false)
    expect(shouldSkipGame(whitelist, '30')).toBe(true)
    expect(shouldSkipGame({ gameFilterMode: '黑名单', gameFilterIds: '' }, '10')).toBe(false)
  })

  it('normalizes legacy values', () => {
    const config = { gameFilterMode: '黑名单', gameFilterIds: '0730，431960 570' }
    expect(shouldSkipGame(config, '730')).toBe(true)
    expect(shouldSkipGame(config, 431960)).toBe(true)
    expect(shouldSkipGame(config, '999')).toBe(false)
  })
})

describe('normalizeAppid (ported from test_game_filter.py)', () => {
  it('strips padding and leading zeros', () => {
    expect(normalizeAppid(' 0730 ')).toBe('730')
    expect(normalizeAppid('570')).toBe('570')
  })

  it('rejects invalid values', () => {
    for (const token of ['', 'abc', '0', '000', '73o', '７３０', '76561198099315021', '4294967296']) {
      expect(normalizeAppid(token), token).toBeNull()
    }
  })

  it('accepts the uint32 upper bound and numeric input', () => {
    expect(normalizeAppid('4294967295')).toBe('4294967295')
    expect(normalizeAppid(730)).toBe('730')
    expect(normalizeAppid(0)).toBeNull()
    expect(normalizeAppid(null)).toBeNull()
  })
})

describe('parseAppids (ported from test_game_filter.py)', () => {
  it('supports mixed separators and dedupes', () => {
    expect(parseAppids('730，431960 570,0730')).toEqual({ valid: ['730', '431960', '570'], invalid: [] })
  })

  it('collects invalid tokens', () => {
    expect(parseAppids('730,abc,76561198099315021')).toEqual({
      valid: ['730'],
      invalid: ['abc', '76561198099315021'],
    })
  })

  it('reports each invalid token once, even when it repeats with different padding', () => {
    expect(parseAppids('x,x, x,1,01')).toEqual({ valid: ['1'], invalid: ['x'] })
    expect(parseAppids('')).toEqual({ valid: [], invalid: [] })
    expect(parseAppids(null)).toEqual({ valid: [], invalid: [] })
  })
})

describe('addAppids / removeAppids / formatAppids (ported from test_game_filter.py)', () => {
  it('adds only new ids', () => {
    expect(addAppids('730,431960', ['570', '0730'])).toEqual({ merged: '730,431960,570', added: ['570'] })
  })

  it('removes existing ids and reports missing ones', () => {
    expect(removeAppids('730,431960', ['730', '999'])).toEqual({
      left: '431960',
      removed: ['730'],
      missing: ['999'],
    })
  })

  it('formats lists and skips blanks', () => {
    expect(formatAppids(['730', ' 570 ', '', '  '])).toBe('730,570')
    expect(formatAppids([])).toBe('')
    expect(formatAppids(undefined)).toBe('')
  })
})
