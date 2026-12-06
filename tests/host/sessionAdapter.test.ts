import { describe, expect, it } from 'vitest'
import { authorityOf, conversationKeyOf, notifyTargetOf, senderKeyOf } from '../../src/host/sessionAdapter.js'
import type { HostSession } from '../../src/host/sessionAdapter.js'

const base = { platform: 'test', selfId: 'bot', userId: 'u1', channelId: '123', guildId: 'g1', isDirect: false, content: '', send: async () => [] }

describe('sessionAdapter', () => {
  it('maps group roles to authority levels', () => {
    expect(authorityOf({ isDirect: false, author: { role: 'owner' } } as unknown as HostSession).authority).toBe(4)
    expect(authorityOf({ isDirect: false, author: { roles: ['admin'] } } as unknown as HostSession).authority).toBe(3)
    expect(authorityOf({ isDirect: false, author: {} } as unknown as HostSession).authority).toBe(1)
    expect(authorityOf({ isDirect: true, author: { role: 'owner' } } as unknown as HostSession).authority).toBe(1)
  })

  it('builds delivery targets only for group sessions', () => {
    expect(notifyTargetOf(base as HostSession)).toEqual({ platform: 'test', selfId: 'bot', channelId: '123', guildId: 'g1' })
    expect(notifyTargetOf({ ...base, isDirect: true } as HostSession)).toBeNull()
  })

  it('keeps sender and price-candidate conversations isolated', () => {
    expect(senderKeyOf(base as HostSession)).toBe('test:u1')
    expect(conversationKeyOf(base as HostSession)).not.toBe(conversationKeyOf({ ...base, userId: 'u2' } as HostSession))
    expect(conversationKeyOf({ ...base, isDirect: true } as HostSession)).not.toBe(conversationKeyOf(base as HostSession))
  })
})
