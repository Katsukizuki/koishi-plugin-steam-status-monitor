import { describe, expect, it } from 'vitest'
import { formatPlayDuration, formatPlayerStatus } from '../../src/domain/format/status.js'
import { buildRankPushScopes } from '../../src/domain/ranking/pushScopes.js'
import { endGameTip } from '../../src/domain/sessionQuit.js'

describe('status formatters (ported from test_status_formatter.py)', () => {
  it('formats an in-game status line', () => {
    expect(
      formatPlayerStatus({
        name: 'Alice',
        gameName: 'Portal 2',
        gameid: '620',
        personastate: 1,
        lastlogoff: null,
        now: 0,
        pollLevel: '1分钟轮询',
      }),
    ).toBe('🟢【Alice】正在玩 Portal 2（1分钟轮询）')
  })

  it('formats an offline status line', () => {
    expect(
      formatPlayerStatus({
        name: 'Alice',
        gameName: null,
        gameid: null,
        personastate: 0,
        lastlogoff: 0,
        now: 0,
        pollLevel: '30分钟轮询',
      }),
    ).toBe('⚪️【Alice】离线（30分钟轮询）')
  })

  it('formats durations', () => {
    expect(formatPlayDuration(12.5)).toBe('12.5分钟')
    expect(formatPlayDuration(90)).toBe('1.5小时')
  })

  it('names the other persona states and the last-seen time', () => {
    const base = { name: 'Bob', gameid: null, now: 3600 * 5, pollLevel: '3分钟轮询' } as const
    expect(formatPlayerStatus({ ...base, personastate: 2 })).toBe('🔴【Bob】忙碌（3分钟轮询）')
    expect(formatPlayerStatus({ ...base, personastate: 3 })).toBe('🟣【Bob】离开（3分钟轮询）')
    expect(formatPlayerStatus({ ...base, personastate: 4 })).toBe('🟣【Bob】打盹（3分钟轮询）')
    expect(formatPlayerStatus({ ...base, personastate: 9 })).toBe('🟡【Bob】在线（3分钟轮询）')
    expect(formatPlayerStatus({ ...base, personastate: 0, lastlogoff: 3600 })).toBe(
      '⚪️【Bob】离线 上次在线 4.0 小时前（3分钟轮询）',
    )
    expect(formatPlayerStatus({ ...base, personastate: 'bad', lastlogoff: '3600' })).toBe(
      '⚪️【Bob】离线 上次在线 4.0 小时前（3分钟轮询）',
    )
  })

  it('falls back to a placeholder game name and treats "0" as not in game', () => {
    expect(formatPlayerStatus({ name: 'A', gameid: '620', now: 0, pollLevel: 'x' })).toBe(
      '🟢【A】正在玩 未知游戏（x）',
    )
    for (const gameid of ['', '0', 0, null, undefined]) {
      expect(formatPlayerStatus({ name: 'A', gameid, personastate: 0, now: 0, pollLevel: 'x' }), String(gameid)).toBe(
        '⚪️【A】离线（x）',
      )
    }
  })

  it('rounds durations the way Python does on exact ties', () => {
    // 75 秒 = 1.25 分钟：Python 的 f"{x:.1f}" 得 "1.2"，toFixed 会得 "1.3"
    expect(formatPlayDuration(1.25)).toBe('1.2分钟')
    expect(formatPlayDuration(59.99)).toBe('60.0分钟')
    expect(formatPlayDuration(60)).toBe('1.0小时')
    expect(formatPlayDuration(0)).toBe('0.0分钟')
  })
})

describe('endGameTip', () => {
  it('picks the text by duration threshold', () => {
    expect(endGameTip(0)).toBe('风扇都没转热，主人就结束了？')
    expect(endGameTip(4.9)).toBe('风扇都没转热，主人就结束了？')
    expect(endGameTip(5)).toBe('杂鱼杂鱼~主人你就这水平？')
    expect(endGameTip(10)).toBe('热身一下就结束了？')
    expect(endGameTip(30)).toBe('歇会儿再来，别太累了喵！')
    expect(endGameTip(60)).toBe('沉浸在游戏世界，时间过得飞快喵！')
    expect(endGameTip(120)).toBe('肝到手软了喵！主人不如陪陪咱~')
    expect(endGameTip(300)).toBe('你吃饭了吗？还是说你已经忘了吃饭这件事？')
    expect(endGameTip(600)).toBe('家里电费都要被你玩光了喵！')
    expect(endGameTip(1200)).toBe("咱都要给你颁发'不眠猫'勋章了！")
    expect(endGameTip(1800)).toBe('主人你还活着喵？你是不是忘了关电脑呀~')
    expect(endGameTip(2399)).toBe('主人你还活着喵？你是不是忘了关电脑呀~')
    expect(endGameTip(2400)).toBe("你已经和椅子合为一体，成为传说中的'椅子精'了喵！")
  })
})

describe('buildRankPushScopes (ported from test_rank_push.py)', () => {
  it('uses each target group as its own data scope by default', () => {
    expect(buildRankPushScopes(['group-a', 'group-b'])).toEqual([
      { target: 'group-a', data: 'group-a' },
      { target: 'group-b', data: 'group-b' },
    ])
  })

  it('keeps delivery targets but shares data in global mode', () => {
    expect(buildRankPushScopes(['group-a', 'group-b'], true)).toEqual([
      { target: 'group-a', data: null },
      { target: 'group-b', data: null },
    ])
  })

  it('normalizes and dedupes group ids while preserving order', () => {
    expect(buildRankPushScopes([123, '123', '', null, ' 456 '])).toEqual([
      { target: '123', data: '123' },
      { target: '456', data: '456' },
    ])
    expect(buildRankPushScopes(undefined)).toEqual([])
  })
})
