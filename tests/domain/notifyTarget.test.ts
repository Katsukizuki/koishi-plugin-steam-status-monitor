import { describe, expect, it } from 'vitest'
import {
  isSendableTarget,
  isValidGroupId,
  sameTarget,
  targetKey,
  toNotifyTarget,
} from '../../src/domain/notifyTarget.js'

describe('isValidGroupId (ported from test_notify_session.py::test_empty_group_id_is_invalid)', () => {
  it('test_empty_group_id_is_invalid', () => {
    expect(isValidGroupId('')).toBe(false)
    expect(isValidGroupId('default')).toBe(false)
    expect(isValidGroupId('980892742')).toBe(true)
    expect(isValidGroupId('GROUP_OPENID_1')).toBe(true)
    expect(isValidGroupId('short')).toBe(false)
  })

  it('treats the reserved name and whitespace like the original', () => {
    expect(isValidGroupId('Default')).toBe(false)
    expect(isValidGroupId('  980892742  ')).toBe(true)
    expect(isValidGroupId(null)).toBe(false)
    expect(isValidGroupId(undefined)).toBe(false)
    // 官方机器人的 OpenID：字母、数字、下划线、连字符，8–128 位
    expect(isValidGroupId('abc_def-GHI0123')).toBe(true)
    expect(isValidGroupId('has space')).toBe(false)
  })
})

describe('sendable targets (ported from test_notify_session.py)', () => {
  const target = (channelId: string, extra: Partial<{ guildId: string | null; platform: string; selfId: string }> = {}) => ({
    platform: extra.platform ?? '3640631607',
    selfId: extra.selfId ?? 'bot',
    channelId,
    guildId: extra.guildId ?? null,
  })

  it('test_empty_autofill_session_is_not_sendable', () => {
    // 原实现里空群号会被补成 `…:GroupMessage:0_`；这里对应“渠道号为空”的目标
    expect(isSendableTarget(target(''))).toBe(false)
    expect(toNotifyTarget(target(''))).toBeNull()
  })

  it('test_real_group_message_session_is_sendable', () => {
    expect(isSendableTarget(target('980892742'))).toBe(true)
  })

  it('test_qq_official_openid_session_is_sendable', () => {
    const openid = 'abc_def-GHI0123'
    expect(isValidGroupId(openid)).toBe(true)
    expect(isSendableTarget(target(openid))).toBe(true)
  })

  it('test_qq_official_openid_with_underscores_is_not_split', () => {
    // 新宿主直接给出渠道 ID，不存在“按下划线拆分会话串”的问题：带下划线的 ID 原样可用
    const session = toNotifyTarget(target('GROUP_OPENID_1'))
    expect(session?.channelId).toBe('GROUP_OPENID_1')
    expect(isSendableTarget(session)).toBe(true)
  })

  it('test_friend_message_session_is_not_sendable', () => {
    // 私聊不会产生投递目标：宿主层只从群聊会话里学习目标，缺失字段的对象也不是目标
    expect(toNotifyTarget({ platform: '4013550048', selfId: 'bot' })).toBeNull()
    expect(toNotifyTarget(null)).toBeNull()
    expect(toNotifyTarget('4013550048:FriendMessage:USER_OPENID_1')).toBeNull()
  })
})

describe('target identity', () => {
  it('keys a target by all four fields and compares guild-less targets exactly', () => {
    const base = { platform: 'onebot', selfId: '1', channelId: '100', guildId: null }
    expect(targetKey(base)).toBe(targetKey({ ...base }))
    expect(sameTarget(base, { ...base })).toBe(true)
    expect(sameTarget(base, { ...base, guildId: '200' })).toBe(false)
    expect(sameTarget(base, { ...base, selfId: '2' })).toBe(false)
    expect(sameTarget(base, null)).toBe(false)
    expect(sameTarget(null, null)).toBe(false)
    // 相同的渠道号、不同的平台，是两个目标
    expect(sameTarget(base, { ...base, platform: 'qq' })).toBe(false)
  })

  it('normalizes the guild id to null when blank', () => {
    expect(toNotifyTarget({ platform: 'a', selfId: 'b', channelId: 'c', guildId: '  ' })).toEqual({
      platform: 'a',
      selfId: 'b',
      channelId: 'c',
      guildId: null,
    })
    // 频道 / 服务器 ID 可以没有；平台、账号、渠道号缺一不可
    expect(toNotifyTarget({ platform: 'a', selfId: 'b', channelId: 'c' })).toEqual({
      platform: 'a',
      selfId: 'b',
      channelId: 'c',
      guildId: null,
    })
    expect(toNotifyTarget({ platform: 'a', selfId: 'b' })).toBeNull()
    expect(toNotifyTarget({ platform: 'a', channelId: 'c' })).toBeNull()
  })
})
