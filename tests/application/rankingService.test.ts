import { describe, expect, it } from 'vitest'
import { RankingService, addDays, playRecordsFromJson, playRecordsToJson, ymd } from '../../src/application/ranking/rankingService.js'
import { createCapturingLogger, createFakeClock } from '../helpers/harness.js'

function createRanking(options: { now?: Date; unix?: number } = {}) {
  const { clock } = createFakeClock()
  const now = options.now ?? new Date(2026, 8, 12, 12, 0)
  clock.nowDate = () => now
  clock.nowSeconds = () => options.unix ?? 1000
  const { logger, lines } = createCapturingLogger()
  const ranking = new RankingService({ clock, logger })
  return { ranking, lines }
}

describe('RankingService (ported from test_ranking.py)', () => {
  it('test_day_key_rolls_over_at_4am', () => {
    expect(createRanking({ now: new Date(2026, 8, 12, 3, 59) }).ranking.dayKey()).toBe('2026-09-11')

    const ranking = createRanking({ now: new Date(2026, 8, 12, 4, 0) }).ranking
    expect(ranking.dayKey()).toBe('2026-09-12')
    expect(ranking.dayKey(-1)).toBe('2026-09-11')
  })

  it('test_record_playtime_dedupes_within_five_minutes', () => {
    const { clock } = createFakeClock()
    let unix = 1000
    clock.nowSeconds = () => unix
    clock.nowDate = () => new Date(2026, 8, 12, 12, 0)
    const ranking = new RankingService({ clock, logger: createCapturingLogger().logger })

    ranking.recordPlaytime('s1', '10', 'GameA', 30)
    ranking.recordPlaytime('s1', '10', 'GameA', 15)
    unix = 1301
    ranking.recordPlaytime('s1', '10', 'GameA', 15)

    const day = ranking.playRecordsView.get('2026-09-12')!.get('s1')!.get('10')!
    expect(day.minutes).toBe(45)
    expect(day.name).toBe('GameA')
  })

  it('test_aggregate_sums_days_and_filters_sids', () => {
    const { ranking } = createRanking()
    ranking.loadPlayRecords({
      '2026-09-12': { s1: { 10: { name: 'A', minutes: 20 } }, s2: { 20: { name: 'B', minutes: 50 } } },
      '2026-09-11': { s1: { 10: { name: 'A', minutes: 10 }, 11: { name: 'C', minutes: 5 } } },
    })

    const rows = ranking.aggregate(2, ['s1'])
    expect(rows.map((row) => row.sid)).toEqual(['s1'])
    expect(rows[0]!.totalMinutes).toBe(35)
    expect(rows[0]!.games.map((game) => game.name)).toEqual(['A', 'C'])
  })

  it('test_target_sids_include_push_routes', () => {
    const { ranking } = createRanking()
    const groups = new Map([['111', ['s1']], ['222', ['s3']]])
    const pushGroups = new Map([['s2', ['111']]])

    expect([...ranking.targetSids(groups, pushGroups, '111')].sort()).toEqual(['s1', 's2'])
    expect([...ranking.targetSids(groups, pushGroups)].sort()).toEqual(['s1', 's3'])
  })

  it('test_record_closed_writes_session_and_playtime', () => {
    const { ranking } = createRanking({ unix: 2000 })
    ranking.recordClosed('s1', '10', 'GameA', 1000, 1600, 10, '111')

    const sessions = ranking.sessionRecordsView.get('s1')!
    expect(sessions[0]!.sessionId).toBe('2026-09-12_1000_10')
    expect(sessions[0]!.durationMin).toBe(10)
    expect(ranking.playRecordsView.get('2026-09-12')!.get('s1')!.get('10')!.minutes).toBe(10)

    ranking.recordClosed('s1', '10', 'GameA', 1000, 1600, 10, '111')
    expect(ranking.sessionRecordsView.get('s1')!.length).toBe(1)
  })
})

describe('RankingService beyond the ported tests', () => {
  it('keeps the insertion order of equal totals instead of sorting numeric keys', () => {
    const { ranking } = createRanking()
    // 两个 17 位 SteamID、时长相同：若用普通对象存账本，键会被按数值重排，平局顺序就不再等于记录顺序
    ranking.recordPlaytime('76561198000000009', '10', 'A', 5)
    ranking.recordPlaytime('76561198000000001', '10', 'B', 5)

    const rows = ranking.aggregate(1, ['76561198000000009', '76561198000000001'])
    expect(rows.map((row) => row.sid)).toEqual(['76561198000000009', '76561198000000001'])
    expect([...ranking.playRecordsView.get('2026-09-12')!.keys()]).toEqual(['76561198000000009', '76561198000000001'])
  })

  it('test_same_session_is_not_duplicated_across_groups (ported from test_session_records.py)', () => {
    const { ranking } = createRanking({ now: new Date(2026, 7, 28, 12, 0) })

    ranking.recordSession({
      sid: 'sid',
      gameid: '730',
      gameName: 'Game',
      startTime: 1000,
      endTime: 1123,
      durationMin: 2.05,
      groupId: 'group-a',
    })
    ranking.recordSession({
      sid: 'sid',
      gameid: '730',
      gameName: 'Game',
      startTime: 1000,
      endTime: 1123,
      durationMin: 2.05,
      groupId: 'group-b',
    })

    const sessions = ranking.sessionRecordsView.get('sid')!
    expect(sessions.length).toBe(1)
    expect(sessions[0]!.durationMin).toBe(2.05)
    expect(sessions[0]!.groupId).toBe('group-a')
  })

  it('ignores non-positive durations and empty game ids', () => {
    const { ranking } = createRanking()
    ranking.recordClosed('s1', '', 'Game', 1000, 1600, 10, 'g1')
    ranking.recordClosed('s1', '10', 'Game', 1000, 1600, 0, 'g1')
    ranking.recordClosed('s1', '10', 'Game', 1000, 1600, -1, 'g1')
    expect(ranking.sessionRecordsView.size).toBe(0)
    expect(ranking.playRecordsView.size).toBe(0)
  })

  it('rounds the session duration the way Python round() does and truncates timestamps', () => {
    const { ranking } = createRanking()
    ranking.recordSession({
      sid: 's1',
      gameid: '10',
      gameName: 'Game',
      startTime: 1000.9,
      endTime: 1600.7,
      durationMin: 2.675,
      groupId: 'g1',
    })
    const record = ranking.sessionRecordsView.get('s1')![0]!
    expect(record.durationMin).toBe(2.67)
    expect(record.startTime).toBe(1000)
    expect(record.endTime).toBe(1600)
    expect(record.sessionId).toBe('2026-09-12_1000_10')
  })

  it('returns an empty ranking without target players', () => {
    const { ranking } = createRanking()
    ranking.recordPlaytime('s1', '10', 'Game', 30)
    expect(ranking.aggregate(1)).toEqual([])
    expect(ranking.aggregate(1, [])).toEqual([])
  })

  it('normalizes odd game names and falls back to 未知游戏', () => {
    const { ranking } = createRanking()
    ranking.recordPlaytime('s1', '10', '', 30)
    ranking.recordPlaytime('s1', '11', ['First', 'Second'], 30)
    const games = ranking.playRecordsView.get('2026-09-12')!.get('s1')!
    expect(games.get('10')!.name).toBe('未知游戏')
    expect(games.get('11')!.name).toBe('First')
  })

  it('prunes day aggregates older than 30 days and session records older than 90 days', () => {
    const { ranking } = createRanking({ now: new Date(2026, 8, 12, 12, 0) })
    ranking.loadPlayRecords({ '2026-08-12': {}, '2026-08-13': {}, '2026-07-01': {} })
    ranking.recordSession({ sid: 's1', gameid: '10', gameName: 'G', startTime: 1, endTime: 2, durationMin: 1, groupId: 'g' })
    ranking.sessionRecordsView.get('s1')!.push({
      sessionId: 'old',
      gameid: '10',
      gameName: 'G',
      startTime: 1,
      endTime: 2,
      durationMin: 1,
      date: '2026-06-13',
      groupId: 'g',
    })
    ranking.sessionRecordsView.get('s1')!.push({
      sessionId: 'edge',
      gameid: '10',
      gameName: 'G',
      startTime: 1,
      endTime: 2,
      durationMin: 1,
      date: '2026-06-14',
      groupId: 'g',
    })

    ranking.prunePlayRecords()
    ranking.pruneSessionRecords()

    expect([...ranking.playRecordsView.keys()].sort()).toEqual(['2026-08-13'])
    // 90 天前当天（含）的记录保留，更早的删除
    expect(ranking.sessionRecordsView.get('s1')!.map((record) => record.sessionId).sort()).toEqual(['2026-09-12_1_10', 'edge'])
  })

  it('round-trips the ledgers through JSON', () => {
    const { ranking } = createRanking()
    ranking.recordClosed('76561198000000001', '570', 'Dota 2', 1000, 1600, 10, 'g1')
    const records = ranking.playRecordsView
    const restored = playRecordsFromJson(JSON.parse(JSON.stringify(playRecordsToJson(records))))
    expect([...restored.get('2026-09-12')!.get('76561198000000001')!.keys()]).toEqual(['570'])
    expect(playRecordsFromJson('garbage').size).toBe(0)
    expect(playRecordsFromJson({ day: null, other: { sid: 'x' } }).size).toBe(1)
  })
})

describe('date helpers', () => {
  it('moves by calendar days across a month boundary and a year boundary', () => {
    expect(ymd(addDays(new Date(2026, 8, 1, 3, 30), -1))).toBe('2026-08-31')
    expect(ymd(addDays(new Date(2026, 0, 1, 23, 59), -1))).toBe('2025-12-31')
    expect(ymd(addDays(new Date(2024, 1, 28), 1))).toBe('2024-02-29')
  })
})
