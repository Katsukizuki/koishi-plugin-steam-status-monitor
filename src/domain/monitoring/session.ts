/**
 * 游玩会话状态机：idle / playing / confirming_exit / closed。
 *
 * 纯函数，不依赖任何宿主或 IO。时间由调用方以 Unix 秒传入。
 * 只有这里会把一局标成 closed。切换游戏立即 close，不进 confirming_exit；
 * 180 秒缓冲只用于“退出后回到同一 gameid”的网络波动。
 */
import { pyStr, pyStrOrEmpty } from '../pyCompat.js'
import { isEmptyGameId } from '../types.js'
import type { SnapshotLike } from '../types.js'

/** 假退出缓冲窗口（秒）。 */
export const NETWORK_FLUCTUATION_WINDOW = 180

export type SessionState = 'playing' | 'confirming_exit' | 'closed'

export type SessionEventKind = 'started' | 'closed' | 'fluctuation'

/** 展示用的附加信息，由应用层在开局后补充，随会话一起持久化。 */
export interface SessionMeta {
  playerName?: string
  gameName?: string
  avatarUrl?: string
}

/** 同一 (groupId, sid) 同一时刻最多一局 playing。 */
export interface PlayingSession {
  readonly sid: string
  readonly gameid: string
  readonly startedAt: number
  readonly state: SessionState
  readonly groupId: string
  readonly exitDeadline: number | null
  readonly exitedAt: number | null
  readonly closedAt: number | null
  readonly meta?: SessionMeta
}

export interface SessionEvent {
  readonly kind: SessionEventKind
  readonly session: PlayingSession
}

export interface SessionApplyResult {
  readonly session: PlayingSession | null
  readonly events: readonly SessionEvent[]
}

export interface SessionApplyOptions {
  sid?: string
  groupId?: string
}

/** 把 gameid 归一为非空字符串；表示“没有在游戏”的取值归一为 null。 */
export function normalizeGameId(gameid: unknown): string | null {
  return isEmptyGameId(gameid) ? null : pyStr(gameid)
}

export function sessionIdOf(session: PlayingSession): string {
  return `${session.startedAt}_${session.gameid}`
}

/** 本局时长（分钟）。结束时间取最初观测到退出的时刻，不含 180 秒等待。 */
export function durationMinOf(session: PlayingSession): number {
  // 对应 Python 的 `self.exited_at or self.closed_at`；时间戳不会是 0，因此空值合并与之等价。
  const end = session.exitedAt ?? session.closedAt
  if (end === null || end === undefined) return 0
  return Math.max(0, (end - session.startedAt) / 60)
}

function openSession(sid: string, gameid: string, now: number, groupId: string): PlayingSession {
  return {
    sid,
    gameid,
    startedAt: now,
    state: 'playing',
    groupId,
    exitDeadline: null,
    exitedAt: null,
    closedAt: null,
  }
}

function closeSession(session: PlayingSession, now: number): PlayingSession {
  const exitedAt = session.exitedAt ?? now
  return { ...session, state: 'closed', closedAt: now, exitedAt, exitDeadline: null }
}

/** 推进一局状态机，返回新的会话与本次产生的事件（按发生顺序）。 */
export function applySession(
  session: PlayingSession | null | undefined,
  snapshot: SnapshotLike,
  now: number,
  opts: SessionApplyOptions = {},
): SessionApplyResult {
  const sid = opts.sid || session?.sid || pyStrOrEmpty(snapshot.steamid)
  const groupId = opts.groupId || session?.groupId || pyStrOrEmpty(snapshot.group_id)
  const current = normalizeGameId(snapshot.gameid)

  if (!session || session.state === 'closed') {
    if (current === null) return { session: session ?? null, events: [] }
    const opened = openSession(sid, current, now, groupId)
    return { session: opened, events: [{ kind: 'started', session: opened }] }
  }

  if (session.state === 'playing') {
    if (current === session.gameid) return { session, events: [] }
    if (current === null) {
      const confirming: PlayingSession = {
        ...session,
        state: 'confirming_exit',
        exitedAt: now,
        exitDeadline: now + NETWORK_FLUCTUATION_WINDOW,
      }
      return { session: confirming, events: [] }
    }
    const closed = closeSession({ ...session, exitedAt: now }, now)
    const opened = openSession(sid, current, now, groupId)
    return {
      session: opened,
      events: [
        { kind: 'closed', session: closed },
        { kind: 'started', session: opened },
      ],
    }
  }

  if (session.state === 'confirming_exit') {
    const deadline = session.exitDeadline ?? now
    if (current === session.gameid) {
      if (now <= deadline) {
        const resumed: PlayingSession = { ...session, state: 'playing', exitedAt: null, exitDeadline: null }
        return { session: resumed, events: [{ kind: 'fluctuation', session: resumed }] }
      }
      const closed = closeSession(session, now)
      const opened = openSession(sid, current, now, groupId)
      return {
        session: opened,
        events: [
          { kind: 'closed', session: closed },
          { kind: 'started', session: opened },
        ],
      }
    }
    if (current === null) {
      if (now >= deadline) {
        const closed = closeSession(session, now)
        return { session: closed, events: [{ kind: 'closed', session: closed }] }
      }
      return { session, events: [] }
    }
    const closed = closeSession(session, now)
    const opened = openSession(sid, current, now, groupId)
    return {
      session: opened,
      events: [
        { kind: 'closed', session: closed },
        { kind: 'started', session: opened },
      ],
    }
  }

  return { session, events: [] }
}
