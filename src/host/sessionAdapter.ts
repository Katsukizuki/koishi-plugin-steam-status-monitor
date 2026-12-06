/** Cordis/Koishi 兼容会话到应用层结构的薄适配。 */
import type { NotifyTarget } from '../domain/notifyTarget.js'
import { pyStr } from '../domain/pyCompat.js'

export interface HostSession {
  platform: string
  selfId: string
  userId: string
  channelId: string
  guildId: string
  isDirect: boolean
  content: string
  send(content: unknown): Promise<unknown>
  author?: { role?: unknown; roles?: unknown; name?: unknown; [key: string]: unknown }
}

export interface SessionAuthority {
  authority: number
  role: 'owner' | 'admin' | 'member'
}

export function authorityOf(session: Pick<HostSession, 'isDirect' | 'author'>): SessionAuthority {
  if (session.isDirect) return { authority: 1, role: 'member' }
  const author = session.author as { role?: unknown; roles?: unknown; [key: string]: unknown } | undefined
  const roles = new Set<string>()
  for (const value of [author?.role, ...(Array.isArray(author?.roles) ? author!.roles : [])]) {
    if (typeof value === 'string' || typeof value === 'number') roles.add(String(value).toLowerCase())
  }
  if (roles.has('owner') || roles.has('guild_owner') || roles.has('群主') || roles.has('4')) return { authority: 4, role: 'owner' }
  if (roles.has('admin') || roles.has('guild_admin') || roles.has('manager') || roles.has('群管') || roles.has('3')) return { authority: 3, role: 'admin' }
  return { authority: 1, role: 'member' }
}

export function notifyTargetOf(session: Pick<HostSession, 'platform' | 'selfId' | 'channelId' | 'guildId' | 'isDirect'>): NotifyTarget | null {
  if (session.isDirect || !session.channelId) return null
  return {
    platform: pyStr(session.platform),
    selfId: pyStr(session.selfId),
    channelId: pyStr(session.channelId),
    guildId: session.guildId ? pyStr(session.guildId) : null,
  }
}

export function senderKeyOf(session: Pick<HostSession, 'platform' | 'userId'>): string {
  return `${pyStr(session.platform)}:${pyStr(session.userId)}`
}

export function conversationKeyOf(session: Pick<HostSession, 'platform' | 'selfId' | 'channelId' | 'userId' | 'isDirect'>): string {
  return [session.platform, session.selfId, session.isDirect ? `direct:${session.userId}` : session.channelId, session.userId].map(pyStr).join('\u0000')
}
