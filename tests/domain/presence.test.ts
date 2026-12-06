import { describe, expect, it } from 'vitest'
import {
  PRESENCE_OFFLINE_DEBOUNCE_SECONDS,
  PRESENCE_OFFLINE_SUPPRESS_SECONDS,
  PRESENCE_PENDING_MAX_STALE_SECONDS,
  PRESENCE_RECHECK_INTERVAL_SECONDS,
  PRESENCE_SETTLE_FRESHNESS_SECONDS,
  hasPresence,
  isOnline,
  presenceTransition,
} from '../../src/domain/monitoring/presence.js'

describe('presenceTransition (ported from PresenceTransitionTests)', () => {
  it('first observation returns none', () => {
    expect(presenceTransition(null, { personastate: 1 })).toBeNull()
    expect(presenceTransition(undefined, { personastate: 1 })).toBeNull()
  })

  it('offline to online', () => {
    expect(presenceTransition({ personastate: 0 }, { personastate: 1 })).toEqual({ kind: 'online' })
  })

  it('online to offline', () => {
    expect(presenceTransition({ personastate: 1 }, { personastate: 0 })).toEqual({ kind: 'offline' })
  })

  it('busy and away count as online', () => {
    expect(presenceTransition({ personastate: 1 }, { personastate: 3 })).toBeNull()
  })

  it('invisible while gaming is not offline', () => {
    expect(presenceTransition({ personastate: 1 }, { personastate: 0, gameid: '730' })).toBeNull()
  })

  it('invisible gaming then online is no change', () => {
    expect(presenceTransition({ personastate: 0, gameid: '730' }, { personastate: 1 })).toBeNull()
  })

  it('legacy baseline without personastate is unknown', () => {
    expect(presenceTransition({ gameid: null, name: 'P' }, { personastate: 1 })).toBeNull()
  })

  it('current without presence fields is unknown', () => {
    expect(presenceTransition({ personastate: 1 }, {})).toBeNull()
  })

  it('zero gameid counts as offline', () => {
    expect(presenceTransition({ personastate: 1, gameid: 0 }, { personastate: 0, gameid: 0 })).toEqual({
      kind: 'offline',
    })
    expect(presenceTransition({ personastate: 1, gameid: 0 }, { personastate: 1, gameid: 0 })).toBeNull()
  })

  it('non numeric personastate does not raise', () => {
    expect(presenceTransition({ personastate: 1 }, { personastate: 'bad' })).toEqual({ kind: 'offline' })
  })
})

describe('isOnline / hasPresence', () => {
  it('treats every empty gameid representation as not in game', () => {
    for (const gameid of [null, undefined, '', 0, '0']) {
      expect(isOnline({ gameid, personastate: 0 }), String(gameid)).toBe(false)
      expect(isOnline({ gameid, personastate: 1 }), String(gameid)).toBe(true)
      expect(hasPresence({ gameid }), String(gameid)).toBe(false)
    }
  })

  it('is online whenever a game id is present, even when marked offline', () => {
    for (const gameid of ['730', 730]) {
      expect(isOnline({ gameid, personastate: 0 })).toBe(true)
      expect(hasPresence({ gameid })).toBe(true)
    }
  })

  it('parses persona state leniently like int()', () => {
    expect(isOnline({ personastate: '3' })).toBe(true)
    expect(isOnline({ personastate: 3.9 })).toBe(true)
    expect(isOnline({ personastate: ' 2 ' })).toBe(true)
    expect(isOnline({ personastate: 'x' })).toBe(false)
    expect(isOnline({ personastate: null })).toBe(false)
    expect(isOnline({ personastate: -1 })).toBe(false)
  })

  it('keeps the documented debounce constants', () => {
    expect(PRESENCE_OFFLINE_DEBOUNCE_SECONDS).toBe(180)
    expect(PRESENCE_RECHECK_INTERVAL_SECONDS).toBe(60)
    expect(PRESENCE_SETTLE_FRESHNESS_SECONDS).toBe(75)
    expect(PRESENCE_PENDING_MAX_STALE_SECONDS).toBe(900)
    expect(PRESENCE_OFFLINE_SUPPRESS_SECONDS).toBe(3600)
  })
})
