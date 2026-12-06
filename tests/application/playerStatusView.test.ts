import { describe, expect, it } from 'vitest'
import {
  PlayerStatusViewService,
  buildPlayerRow,
  formatAlllistText,
  pollStr,
  sortRowsForImage,
  type PlayerRow,
} from '../../src/application/views/playerStatusView.js'
import { MonitorState } from '../../src/application/state/monitorState.js'
import { createFakeClock } from '../helpers/harness.js'
import type { PlayerSnapshot } from '../../src/domain/types.js'

function createView() {
  const state = new MonitorState()
  state.groupSteamIds.set('primary', ['sid-primary'])
  state.groupSteamIds.set('push', [])
  state.pushGroups.set('sid-primary', ['push'])
  state.nextPollTime.set('primary', new Map([['sid-primary', 130]]))
  const { clock } = createFakeClock()
  const view = new PlayerStatusViewService({
    state,
    clock,
    steam: {
      fetchPlayerStatusesBatch: async (ids) => new Map(ids.map((sid) => [sid, { name: 'Player', gameid: '730', gameextrainfo: 'Counter-Strike 2', avatarfull: '', personastate: 1 }])),
      getChineseGameName: async (_gameid, game) => game || '未知游戏',
    },
    sessions: {
      startedAt: (groupId, sid, gameid) => groupId === 'primary' && sid === 'sid-primary' && String(gameid) === '730' ? 100 : null,
    },
    displayName: (_sid, name) => name,
  })
  return { state, view }
}

describe('build_player_row (ported from test_player_row.py)', () => {
  it('test_build_player_row_error_when_status_missing', () => {
    const row = buildPlayerRow({ sid: 's1', status: null, name: '玩家' })
    expect(row.status).toBe('error')
    expect(row.playStr).toBe('获取失败')
  })

  it('test_build_player_row_playing_uses_session_start', () => {
    const row = buildPlayerRow({
      sid: 's1',
      status: { gameid: '10', avatarfull: 'http://a', lastlogoff: 1 },
      name: '玩家',
      zhGameName: '艾尔登法环',
      startTime: 1000,
      now: 2800,
    })
    expect(row.status).toBe('playing')
    expect(row.game).toBe('艾尔登法环')
    expect(row.playStr).toBe('30.0分钟')
  })

  it('test_build_player_row_keeps_extra_fields_for_alllist', () => {
    const row = buildPlayerRow({ sid: 's1', status: null, name: '玩家', extra: { groupId: '111', pollStr: '下次轮询30秒后' } })
    expect(row.groupId).toBe('111')
    expect(row.pollStr).toBe('下次轮询30秒后')
    expect(row.status).toBe('error')
  })

  it('test_build_player_row_offline_uses_lastlogoff', () => {
    const row = buildPlayerRow({ sid: 's1', status: { personastate: 0, lastlogoff: 1000, avatar: 'http://a' }, name: '玩家', now: 4600 })
    expect(row.status).toBe('offline')
    expect(row.playStr).toBe('上次在线 1.0 小时前')
  })
})

describe('PlayerStatusViewTests (ported from test_player_status_view.py)', () => {
  it('test_group_ids_include_push_targets', () => {
    const { view } = createView()
    const { direct, push, combined } = view.steamIdsForGroup('push')
    expect(direct).toEqual([])
    expect(push).toEqual(['sid-primary'])
    expect(combined).toEqual(['sid-primary'])
    expect(view.primaryGroupOf('sid-primary', 'push')).toBe('primary')
  })

  it('test_push_group_rows_read_primary_session', async () => {
    const { view } = createView()
    const rows = await view.buildGroupRows('push', 160)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.status).toBe('playing')
    expect(rows[0]!.playStr).toBe('1.0分钟')
  })

  it('test_all_rows_include_poll_and_group', async () => {
    const { view } = createView()
    const rows = await view.buildAllRows(100)
    expect(rows.map((row) => row.groupId)).toEqual(['primary'])
    expect(rows[0]!.pollStr).toBe('下次轮询30秒后')
  })

  it('test_alllist_text_and_image_sort', () => {
    const rows: PlayerRow[] = [
      { sid: 's2', name: 'B', status: 'offline', game: '', playStr: '', groupId: 'g1', avatarUrl: '', gameid: '', lastlogoff: null },
      { sid: 's1', name: 'A', status: 'playing', game: 'Game', playStr: '10.0分钟', groupId: 'g1', avatarUrl: '', gameid: '', lastlogoff: null },
    ]
    expect(sortRowsForImage(rows).map((row) => row.sid)).toEqual(['s1', 's2'])
    const text = formatAlllistText(rows)
    expect(text).toContain('群: g1')
    expect(text).toContain('正在玩：Game')
    expect(text).toContain('在线: 1 / 总数: 2')
  })
})

describe('Steam list routing (ported from test_steam_list_routing.py)', () => {
  it('test_push_group_uses_primary_group_play_time_cache', async () => {
    const { view } = createView()
    const rows = await view.buildGroupRows('push', 160)
    expect(rows[0]!.status).toBe('playing')
    expect(rows[0]!.playStr).not.toBe('获取失败')
  })

  it('test_handle_steam_list_uses_passed_group_id', async () => {
    const { view } = createView()
    const rows = await view.buildGroupRows('push', 160)
    expect(rows[0]!.sid).toBe('sid-primary')
  })

  it('test_list_maps_persona_state', async () => {
    for (const [personastate, expected] of [[2, 'busy'], [3, 'away'], [4, 'snooze']] as const) {
      const state = new MonitorState()
      state.groupSteamIds.set('primary', ['sid1'])
      const { clock } = createFakeClock()
      const view = new PlayerStatusViewService({
        state,
        clock,
        steam: {
          fetchPlayerStatusesBatch: async (ids) => new Map(ids.map((sid) => [sid, { name: 'Player', personastate } as PlayerSnapshot])),
          getChineseGameName: async (_gameid, game) => game || '未知游戏',
        },
        sessions: { startedAt: () => null },
        displayName: (_sid, name) => name,
      })
      const rows = await view.buildGroupRows('primary', 100)
      expect(rows.map((row) => row.status)).toEqual([expected])
    }
  })
})

describe('player view extras', () => {
  it('formats poll countdowns and handles missing names', () => {
    expect(pollStr(130, 100)).toBe('下次轮询30秒后')
    expect(pollStr(460, 100)).toBe('下次轮询6分钟后')
    const row = buildPlayerRow({ sid: 's1', status: { personastate: 1 }, now: 100 })
    expect(row.name).toBe('s1')
    expect(row.status).toBe('online')
  })

  it('treats zero game ids as not playing and formats hour-long sessions', () => {
    const row = buildPlayerRow({ sid: 's1', status: { gameid: '0', personastate: 1 }, startTime: 100, now: 7300 })
    expect(row.status).toBe('online')
    const playing = buildPlayerRow({ sid: 's1', status: { gameid: '570' }, startTime: 100, now: 7300, zhGameName: 'Dota 2' })
    expect(playing.playStr).toBe('2.0小时')
  })
})
