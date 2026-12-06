/**
 * Host 无关的 @用户解析与 QQ 头像地址。
 *
 * 对应原插件 src/shared/utils/mentions.py。事件只通过下面这个窄接口读取，
 * 因此 application 与测试都不需要 import AstrBot / Satori 类型。
 */
import { pyIsDigit, pyStr } from '../../domain/pyCompat.js'

export interface MentionComponent {
  qq?: unknown
}

export interface MentionEvent {
  get_self_id?(): unknown
  getSelfId?(): unknown
  get_bot_id?(): unknown
  getBotId?(): unknown
  get_message_str?(): unknown
  getMessageStr?(): unknown
  message_str?: unknown
  get_messages?(): unknown
  getMessages?(): unknown
}

const MENTION_RE = /\[CQ:at,qq=([^,\]]+)[^\]]*\]|\[At:([^\]]+)\]|@[^(\s]+?\(([^)]+)\)|@([A-Za-z0-9_-]+)/g

export function isValidUserId(value: unknown): boolean {
  const text = pyStr(value ?? '').trim()
  if (!text) return false
  if (pyIsDigit(text)) return text.length >= 5
  return /^[A-Za-z0-9_-]{8,64}$/.test(text)
}

export function qqAvatarUrl(userId: unknown): string | null {
  const text = pyStr(userId ?? '').trim()
  if (!text || !pyIsDigit(text)) return null
  return `https://q1.qlogo.cn/g?b=qq&nk=${text}&s=640`
}

function selfIds(event: MentionEvent | null | undefined): Set<string> {
  const ids = new Set<string>()
  if (!event) return ids
  for (const getter of [event.get_self_id, event.getSelfId, event.get_bot_id, event.getBotId]) {
    if (typeof getter !== 'function') continue
    try {
      const value = pyStr(getter.call(event) ?? '').trim()
      if (value) ids.add(value)
    } catch {
      // 与原实现一致：单个 getter 失败不影响其它来源。
    }
  }
  return ids
}

function idsFromText(value: unknown): string[] {
  const found: string[] = []
  for (const match of pyStr(value ?? '').matchAll(MENTION_RE)) {
    const uid = pyStr(match.slice(1).find((group) => group !== undefined) ?? '').trim()
    if (isValidUserId(uid)) found.push(uid)
  }
  return found
}

function eventMessageText(event: MentionEvent | null | undefined): string {
  if (!event) return ''
  for (const getter of [event.get_message_str, event.getMessageStr]) {
    if (typeof getter !== 'function') continue
    try {
      return pyStr(getter.call(event) ?? '')
    } catch {
      return ''
    }
  }
  return pyStr(event.message_str ?? '')
}

function idsFromEvent(event: MentionEvent | null | undefined): string[] {
  if (!event) return []
  const getter = event.get_messages ?? event.getMessages
  if (typeof getter !== 'function') return []
  let messages: unknown
  try {
    messages = getter.call(event)
  } catch {
    return []
  }
  if (!Array.isArray(messages)) return []
  const found: string[] = []
  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') continue
    const qq = (raw as MentionComponent).qq
    if (qq === undefined || qq === null) continue
    const uid = pyStr(qq).trim()
    if (isValidUserId(uid)) found.push(uid)
  }
  return found
}

/** 按文本、完整消息、消息链、原始参数的顺序找第一个非机器人用户。 */
export function parseMentionedUserId(value: unknown = '', event?: MentionEvent | null): string | null {
  const text = pyStr(value ?? '')
  const excluded = selfIds(event)
  for (const source of [text, eventMessageText(event)]) {
    for (const uid of idsFromText(source)) {
      if (!excluded.has(uid)) return uid
    }
  }
  for (const uid of idsFromEvent(event)) {
    if (!excluded.has(uid)) return uid
  }
  const fallback = text.trim().replace(/^@+/, '')
  if (isValidUserId(fallback) && !excluded.has(fallback)) return fallback
  return null
}
