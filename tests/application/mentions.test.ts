import { describe, expect, it } from 'vitest'
import { parseMentionedUserId, qqAvatarUrl } from '../../src/application/commands/mentions.js'

describe('mentions (ported from test_mentions.py)', () => {
  it('test_parse_numeric_qq_from_cq_and_at_text', () => {
    expect(parseMentionedUserId('[CQ:at,qq=123456789]')).toBe('123456789')
    expect(parseMentionedUserId('[At:123456789]')).toBe('123456789')
    expect(parseMentionedUserId('@昵称(123456789)')).toBe('123456789')
    expect(parseMentionedUserId('@123456789')).toBe('123456789')
  })

  it('test_parse_qq_official_user_openid', () => {
    const uid = 'USER_OPENID_1'
    expect(parseMentionedUserId(`[CQ:at,qq=${uid}]`)).toBe(uid)
    expect(parseMentionedUserId(`[At:${uid}]`)).toBe(uid)
    expect(parseMentionedUserId(`@昵称(${uid})`)).toBe(uid)
    expect(parseMentionedUserId(`@${uid}`)).toBe(uid)
    expect(parseMentionedUserId(uid)).toBe(uid)
  })

  it('test_parse_skips_bot_self_and_reads_message_chain', () => {
    const event = {
      get_self_id: () => 'BOT_OPENID',
      get_messages: () => [{ qq: 'BOT_OPENID' }, { qq: 'USER_OPENID_1' }],
    }
    expect(parseMentionedUserId('', event)).toBe('USER_OPENID_1')
    expect(parseMentionedUserId('@BOT_OPENID', event)).toBe('USER_OPENID_1')
  })

  it('test_parse_reads_full_message_str_when_arg_empty', () => {
    const event = {
      get_self_id: () => 'BOT_OPENID',
      get_message_str: () => '/steamwho @USER_OPENID_1',
      get_messages: () => [],
    }
    expect(parseMentionedUserId('', event)).toBe('USER_OPENID_1')
  })

  it('test_qq_avatar_url_only_for_numeric_qq', () => {
    expect(qqAvatarUrl('123456789')).toBe('https://q1.qlogo.cn/g?b=qq&nk=123456789&s=640')
    expect(qqAvatarUrl('USER_OPENID_1')).toBeNull()
    expect(qqAvatarUrl('')).toBeNull()
  })
})
