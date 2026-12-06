import { describe, expect, it } from 'vitest'
import {
  NETWORK_FLUCTUATION_WINDOW,
  applySession,
  durationMinOf,
  normalizeGameId,
  sessionIdOf,
} from '../../src/domain/monitoring/session.js'
import type { PlayingSession, SessionApplyResult } from '../../src/domain/monitoring/session.js'

const snap = (gameid: unknown, sid = 'sid') => ({ steamid: sid, gameid })

const kinds = (events: readonly { kind: string }[]) => events.map((event) => event.kind)

/** 便捷断言：会话（或状态机返回对象里的会话）一定存在。 */
function mustSession(
  value: PlayingSession | null | undefined | SessionApplyResult,
): PlayingSession {
  const session = value && 'session' in value ? value.session : value
  if (!session) throw new Error('expected a session')
  return session
}

describe('applySession (ported from test_playing_session.py)', () => {
  it('start opens playing', () => {
    const { session, events } = applySession(null, snap('730'), 1000, { sid: 'sid', groupId: 'g1' })
    expect(mustSession(session).state).toBe('playing')
    expect(mustSession(session).gameid).toBe('730')
    expect(mustSession(session).startedAt).toBe(1000)
    expect(kinds(events)).toEqual(['started'])
  })

  it('exit enters confirming then resume', () => {
    const playing = mustSession(applySession(null, snap('730'), 1000, { sid: 'sid', groupId: 'g1' }))
    const confirming = applySession(playing, snap(null), 1600, { sid: 'sid', groupId: 'g1' })
    expect(mustSession(confirming).state).toBe('confirming_exit')
    expect(mustSession(confirming).exitDeadline).toBe(1780)
    expect(confirming.events).toEqual([])

    const resumed = applySession(mustSession(confirming), snap('730'), 1630, { sid: 'sid', groupId: 'g1' })
    expect(mustSession(resumed).state).toBe('playing')
    expect(mustSession(resumed).exitDeadline).toBeNull()
    expect(kinds(resumed.events)).toEqual(['fluctuation'])
  })

  it('exit timeout closes once', () => {
    const playing = mustSession(applySession(null, snap('730'), 1000, { sid: 'sid', groupId: 'g1' }))
    const confirming = mustSession(applySession(playing, snap(null), 1600, { sid: 'sid', groupId: 'g1' }))
    const closed = applySession(confirming, snap(null), 1780, { sid: 'sid', groupId: 'g1' })
    expect(mustSession(closed).state).toBe('closed')
    expect(kinds(closed.events)).toEqual(['closed'])
    expect(sessionIdOf(mustSession(closed))).toBe('1000_730')

    const still = applySession(mustSession(closed), snap(null), 1800, { sid: 'sid', groupId: 'g1' })
    expect(mustSession(still).state).toBe('closed')
    expect(still.events).toEqual([])
  })

  it('switch closes previous immediately', () => {
    const playing = mustSession(applySession(null, snap('730'), 1000, { sid: 'sid', groupId: 'g1' }))
    const current = applySession(playing, snap('570'), 1600, { sid: 'sid', groupId: 'g1' })
    expect(mustSession(current).state).toBe('playing')
    expect(mustSession(current).gameid).toBe('570')
    expect(kinds(current.events)).toEqual(['closed', 'started'])
    const closed = current.events[0]!.session
    expect(closed.gameid).toBe('730')
    expect(closed.state).toBe('closed')
  })

  it('confirming exit then other game closes immediately', () => {
    const playing = mustSession(applySession(null, snap('730'), 1000, { sid: 'sid', groupId: 'g1' }))
    const confirming = mustSession(applySession(playing, snap(null), 1600, { sid: 'sid', groupId: 'g1' }))
    const current = applySession(confirming, snap('570'), 1630, { sid: 'sid', groupId: 'g1' })
    expect(mustSession(current).gameid).toBe('570')
    expect(mustSession(current).state).toBe('playing')
    expect(kinds(current.events)).toEqual(['closed', 'started'])
    expect(current.events[0]!.session.gameid).toBe('730')
  })

  it('switch back to a is a new session', () => {
    const playingA = mustSession(applySession(null, snap('730'), 1000, { sid: 'sid', groupId: 'g1' }))
    const playingB = mustSession(applySession(playingA, snap('570'), 1600, { sid: 'sid', groupId: 'g1' }))
    const playingA2 = applySession(playingB, snap('730'), 1700, { sid: 'sid', groupId: 'g1' })
    expect(mustSession(playingA2).gameid).toBe('730')
    expect(mustSession(playingA2).startedAt).toBe(1700)
    expect(kinds(playingA2.events)).toEqual(['closed', 'started'])
    expect(sessionIdOf(mustSession(playingA2))).not.toBe(sessionIdOf(playingA))
  })

  it('groups hold independent sessions with same session id', () => {
    const a = mustSession(applySession(null, snap('730'), 1000, { sid: 'sid', groupId: 'g1' }))
    const b = mustSession(applySession(null, snap('730'), 1000, { sid: 'sid', groupId: 'g2' }))
    const eventsA = applySession(a, snap('570'), 1600, { sid: 'sid', groupId: 'g1' }).events
    const eventsB = applySession(b, snap('570'), 1600, { sid: 'sid', groupId: 'g2' }).events
    expect(eventsA[0]!.session.groupId).toBe('g1')
    expect(eventsB[0]!.session.groupId).toBe('g2')
    expect(sessionIdOf(eventsA[0]!.session)).toBe(sessionIdOf(eventsB[0]!.session))
    expect(sessionIdOf(eventsA[0]!.session)).toBe('1000_730')
  })
})

describe('applySession (boundary cases)', () => {
  it('treats every "not in game" representation as idle', () => {
    for (const gameid of [null, undefined, '', '0', 0]) {
      const { session, events } = applySession(null, snap(gameid), 1000)
      expect(session).toBeNull()
      expect(events).toEqual([])
    }
  })

  it('keeps playing when the snapshot shows the same game', () => {
    const playing = mustSession(applySession(null, snap('730'), 1000))
    const result = applySession(playing, snap('730'), 2000)
    expect(result.session).toBe(playing)
    expect(result.events).toEqual([])
  })

  it('resumes at exactly the deadline and closes one second later', () => {
    const playing = mustSession(applySession(null, snap('730'), 1000))
    const confirming = mustSession(applySession(playing, snap(null), 1600))
    const atDeadline = applySession(confirming, snap('730'), 1600 + NETWORK_FLUCTUATION_WINDOW)
    expect(mustSession(atDeadline).state).toBe('playing')
    expect(kinds(atDeadline.events)).toEqual(['fluctuation'])

    const late = applySession(confirming, snap('730'), 1600 + NETWORK_FLUCTUATION_WINDOW + 1)
    expect(mustSession(late).state).toBe('playing')
    expect(kinds(late.events)).toEqual(['closed', 'started'])
    expect(late.events[0]!.session.gameid).toBe('730')
  })

  it('stays in confirming_exit before the deadline', () => {
    const playing = mustSession(applySession(null, snap('730'), 1000))
    const confirming = mustSession(applySession(playing, snap(null), 1600))
    const waiting = applySession(confirming, snap(null), 1779)
    expect(waiting.session).toBe(confirming)
    expect(waiting.events).toEqual([])
  })

  it('falls back to the snapshot for sid and group id', () => {
    const { session } = applySession(null, { steamid: '76561198000000000', group_id: 'g9', gameid: '10' }, 5)
    expect(mustSession(session).sid).toBe('76561198000000000')
    expect(mustSession(session).groupId).toBe('g9')
  })

  it('carries display meta through exit and resume, but not into a new session', () => {
    const playing: PlayingSession = {
      ...mustSession(applySession(null, snap('730'), 1000)),
      meta: { playerName: 'P', gameName: 'GameA', avatarUrl: 'https://example.test/a.png' },
    }
    const confirming = mustSession(applySession(playing, snap(null), 1600))
    expect(confirming.meta).toEqual(playing.meta)
    const closed = applySession(confirming, snap(null), 1800).events[0]!.session
    expect(closed.meta).toEqual(playing.meta)
    const switched = applySession(playing, snap('570'), 1600)
    expect(mustSession(switched).meta).toBeUndefined()
  })

  it('does not mutate the previous session object', () => {
    const playing = mustSession(applySession(null, snap('730'), 1000))
    const snapshot = { ...playing }
    applySession(playing, snap(null), 1600)
    expect(playing).toEqual(snapshot)
  })
})

describe('normalizeGameId / durationMinOf', () => {
  it('normalizes game ids to a non-empty string or null', () => {
    expect(normalizeGameId('730')).toBe('730')
    expect(normalizeGameId(730)).toBe('730')
    expect(normalizeGameId('0')).toBeNull()
    expect(normalizeGameId(0)).toBeNull()
    expect(normalizeGameId('')).toBeNull()
    expect(normalizeGameId(null)).toBeNull()
  })

  it('measures duration from the first observed exit, not the close time', () => {
    const playing = mustSession(applySession(null, snap('730'), 1000))
    expect(durationMinOf(playing)).toBe(0)
    const confirming = mustSession(applySession(playing, snap(null), 1600))
    expect(durationMinOf(confirming)).toBe(10)
    const closed = applySession(confirming, snap(null), 1780).events[0]!.session
    expect(durationMinOf(closed)).toBe(10)
  })

  it('never reports a negative duration', () => {
    const closed: PlayingSession = {
      sid: 's',
      gameid: '730',
      startedAt: 5000,
      state: 'closed',
      groupId: 'g',
      exitDeadline: null,
      exitedAt: 100,
      closedAt: 200,
    }
    expect(durationMinOf(closed)).toBe(0)
  })
})
