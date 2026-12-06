import { describe, expect, it, vi } from 'vitest'
import {
  executeAchievementBlacklistCommand,
  type AchievementBlacklistCommandDeps,
  type AchievementBlacklistStorePort,
} from '../../src/application/commands/achievementBlacklist.js'
import { findCommand } from '../../src/application/commands/commandCatalog.js'
import type { BlacklistEntry } from '../../src/application/achievements/blacklistStore.js'

class MemoryAchievementBlacklistStore implements AchievementBlacklistStorePort {
  readonly entries = new Map<string, BlacklistEntry>()
  writes = 0

  constructor(entries: Record<string, Partial<BlacklistEntry>> = {}) {
    for (const [appid, meta] of Object.entries(entries)) {
      this.entries.set(appid, {
        gameName: meta.gameName ?? '',
        addedAt: meta.addedAt ?? 0,
        reason: meta.reason ?? 'no_stats',
        source: meta.source ?? 'auto',
      })
    }
  }

  listEntries(): readonly (readonly [string, BlacklistEntry])[] {
    return [...this.entries].sort(([a, am], [b, bm]) => {
      const left = am.addedAt || 0
      const right = bm.addedAt || 0
      if (!left && !right) return Number(a) - Number(b)
      if (!left) return 1
      if (!right) return -1
      return right - left || Number(a) - Number(b)
    })
  }

  remove(appids: readonly string[]): { removed: string[]; missing: string[] } {
    const removed: string[] = []
    const missing: string[] = []
    for (const appid of appids) {
      if (this.entries.delete(appid)) removed.push(appid)
      else missing.push(appid)
    }
    if (removed.length) this.writes += 1
    return { removed, missing }
  }

  clear(): number {
    const count = this.entries.size
    if (count) this.writes += 1
    this.entries.clear()
    return count
  }

  updateNames(mapping: ReadonlyMap<string, unknown> | Record<string, unknown>): number {
    const entries = mapping instanceof Map ? [...mapping] : Object.entries(mapping)
    let filled = 0
    for (const [appid, value] of entries) {
      const current = this.entries.get(appid)
      const name = String(value ?? '').trim()
      if (!current || current.gameName || !name) continue
      current.gameName = name
      filled += 1
    }
    if (filled) this.writes += 1
    return filled
  }
}

function deps(store: MemoryAchievementBlacklistStore, extra: Partial<AchievementBlacklistCommandDeps> = {}): AchievementBlacklistCommandDeps {
  return { store, ...extra }
}

async function runText(store: MemoryAchievementBlacklistStore, rawArgs: string, extra: Partial<AchievementBlacklistCommandDeps> = {}): Promise<string> {
  const result = await executeAchievementBlacklistCommand(deps(store, extra), rawArgs)
  expect(result.kind).toBe('text')
  return result.kind === 'text' ? result.text : ''
}

function manyEntries(count: number): Record<string, Partial<BlacklistEntry>> {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => [
    String(1000 + index),
    { gameName: `G${index}`, addedAt: 100 + index, reason: 'no_stats', source: 'auto' },
  ]))
}

describe('AchievementBlacklistCommandTests (ported from test_achievement_blacklist_command.py)', () => {
  it('test_list_renders_single_image', async () => {
    const store = new MemoryAchievementBlacklistStore({
      730: { gameName: 'CS2', addedAt: 1700000000, reason: 'no_stats', source: 'auto' },
    })
    const render = vi.fn(async () => Buffer.alloc(1001))
    const result = await executeAchievementBlacklistCommand(deps(store, { render }), '')
    expect(result.kind).toBe('image')
    expect(render).toHaveBeenCalledTimes(1)
    if (result.kind === 'image') expect(result.data.length).toBeGreaterThan(1000)
  })

  it('test_list_image_contains_all_entries', async () => {
    const store = new MemoryAchievementBlacklistStore(manyEntries(86))
    const rendered: unknown[] = []
    const result = await executeAchievementBlacklistCommand(deps(store, {
      render: async (entries) => {
        rendered.push(entries)
        return Buffer.alloc(1001)
      },
    }), '')
    expect(result.kind).toBe('image')
    expect(rendered[0]).toHaveLength(86)
  })

  it('test_names_backfills_missing_only', async () => {
    const store = new MemoryAchievementBlacklistStore({
      730: { gameName: '', addedAt: 2 },
      570: { gameName: '已有名字', addedAt: 1 },
    })
    const fetchNames = vi.fn(async () => ({ 730: 'Counter-Strike 2' }))
    const text = await runText(store, 'names', { fetchNames })
    expect(fetchNames).toHaveBeenCalledWith(['730'])
    expect(store.entries.get('730')?.gameName).toBe('Counter-Strike 2')
    expect(store.entries.get('570')?.gameName).toBe('已有名字')
    expect(text).toContain('已补全 1 条游戏名')
    expect(text).toContain('所有条目均已有游戏名')
  })

  it('test_names_reports_remaining_unknown', async () => {
    const store = new MemoryAchievementBlacklistStore({ 730: { addedAt: 2 }, 999999: { addedAt: 1 } })
    const text = await runText(store, 'names', { fetchNames: async () => ({ 730: 'CS2' }) })
    expect(text).toContain('已补全 1 条')
    expect(text).toContain('仍有 1 条未查到')
  })

  it('test_names_when_all_have_names', async () => {
    const store = new MemoryAchievementBlacklistStore({ 730: { gameName: 'CS2', addedAt: 1 } })
    expect(await runText(store, 'names')).toContain('全部已有游戏名')
  })

  it('test_names_query_failure_is_safe', async () => {
    const store = new MemoryAchievementBlacklistStore({ 730: { addedAt: 1 } })
    const text = await runText(store, 'names', {
      fetchNames: async () => { throw new Error('network down') },
    })
    expect(text).toContain('查询 Steam 商店失败')
    expect(store.entries.get('730')?.gameName).toBe('')
  })

  it('test_empty_list_falls_back_to_text', async () => {
    const store = new MemoryAchievementBlacklistStore()
    expect(await runText(store, '')).toContain('成就黑名单为空')
  })

  it('test_render_failure_falls_back_to_text', async () => {
    const store = new MemoryAchievementBlacklistStore({ 730: { gameName: 'CS2', addedAt: 1 } })
    const text = await runText(store, '', { render: () => { throw new Error('boom') } })
    expect(text).toContain('图片渲染失败')
    expect(text).toContain('730')
  })

  it('test_text_first_page_has_20_rows', async () => {
    const store = new MemoryAchievementBlacklistStore(manyEntries(45))
    const text = await runText(store, 'list text')
    const rows = text.split('\n').filter((line) => /^\d+\. /.test(line))
    expect(rows).toHaveLength(20)
    expect(text).toContain('共 45 条，第 1/3 页')
  })

  it('test_text_second_page_offsets_numbering', async () => {
    const store = new MemoryAchievementBlacklistStore(manyEntries(25))
    const text = await runText(store, 'list text 2')
    const rows = text.split('\n').filter((line) => /^\d+\. /.test(line))
    expect(rows).toHaveLength(5)
    expect(rows[0]).toMatch(/^21\. /)
  })

  it('test_text_page_overflow_clamped', async () => {
    const store = new MemoryAchievementBlacklistStore(manyEntries(25))
    expect(await runText(store, 'list text 99')).toContain('第 2/2 页')
  })

  it('test_invalid_page_rejected', async () => {
    expect(await runText(new MemoryAchievementBlacklistStore(), 'list x')).toContain('页码应为正整数')
  })

  it('test_legacy_row_shows_unknown_time', async () => {
    const store = new MemoryAchievementBlacklistStore({
      1905180: { gameName: 'OBS Studio', addedAt: 0, reason: 'legacy', source: 'legacy' },
      3578660: { gameName: '', addedAt: 0, reason: 'legacy', source: 'legacy' },
    })
    const text = await runText(store, 'list text')
    expect(text).toContain('1905180 | OBS Studio | 时间未知 | 历史遗留')
    expect(text).toContain('3578660 | 名称未知 | 时间未知 | 历史遗留')
  })

  it('test_pipe_in_name_escaped', async () => {
    const store = new MemoryAchievementBlacklistStore({ 730: { gameName: 'A|B', addedAt: 1 } })
    expect(await runText(store, 'list text')).toContain('A／B')
  })

  it('test_fetch_failed_reason_label', async () => {
    const store = new MemoryAchievementBlacklistStore({ 730: { gameName: 'CS2', addedAt: 1700000000, reason: 'fetch_failed_10x' } })
    expect(await runText(store, 'list text')).toContain('当天失败10次')
  })

  it('test_delete_single_purges_caches', async () => {
    const store = new MemoryAchievementBlacklistStore({ 730: { gameName: 'CS2', addedAt: 1 }, 570: { gameName: 'Dota', addedAt: 2 } })
    const purge = vi.fn()
    const text = await runText(store, 'del 730', { purge })
    expect(store.entries.has('730')).toBe(false)
    expect(purge).toHaveBeenCalledWith(['730'])
    expect(text).toContain('已从成就黑名单删除：730')
    expect(text).toContain('剩余 1 条')
  })

  it('test_delete_multiple_with_missing', async () => {
    const store = new MemoryAchievementBlacklistStore({ 730: { addedAt: 1 }, 570: { addedAt: 2 } })
    const text = await runText(store, 'del 730,999')
    expect(text).toContain('不在名单中：999')
    expect([...store.entries.keys()]).toEqual(['570'])
  })

  it('test_delete_missing_does_not_write', async () => {
    const store = new MemoryAchievementBlacklistStore({ 730: { addedAt: 1 } })
    const text = await runText(store, 'del 999')
    expect(store.writes).toBe(0)
    expect(text).toContain('不在成就黑名单中')
  })

  it('test_delete_three_space_separated_ids', async () => {
    const store = new MemoryAchievementBlacklistStore({ 730: { addedAt: 1 }, 570: { addedAt: 2 }, 431960: { addedAt: 3 } })
    await runText(store, 'del 730 570 431960')
    expect(store.entries.size).toBe(0)
  })

  it('test_delete_all', async () => {
    const store = new MemoryAchievementBlacklistStore(manyEntries(5))
    const purge = vi.fn()
    const text = await runText(store, 'del all', { purge })
    expect(store.entries.size).toBe(0)
    expect(purge).toHaveBeenCalledWith(expect.arrayContaining(['1000', '1004']))
    expect(text).toContain('共移除 5 条')
  })

  it('test_delete_all_mixed_rejected', async () => {
    const store = new MemoryAchievementBlacklistStore({ 730: { addedAt: 1 } })
    const text = await runText(store, 'del all 730')
    expect(text).toContain('不能与其他 AppID 同时使用')
    expect(store.entries.has('730')).toBe(true)
  })

  it('test_invalid_token_rejects_whole', async () => {
    const store = new MemoryAchievementBlacklistStore({ 730: { addedAt: 1 } })
    const text = await runText(store, 'del 730,abc')
    expect(text).toContain('无法识别为 AppID')
    expect(store.entries.has('730')).toBe(true)
  })

  it('test_steamid64_hint', async () => {
    const text = await runText(new MemoryAchievementBlacklistStore(), 'del 76561198099315021')
    expect(text).toContain('SteamID64')
  })

  it('test_alias_forms_parse', async () => {
    for (const alias of ['achbl', 'ABL', 'achievement_bl', 'abl']) {
      const store = new MemoryAchievementBlacklistStore({ 730: { gameName: 'CS2', addedAt: 1 } })
      const found = findCommand(`/steam ${alias}`)
      expect(found?.command.key).toBe('steamAchievementBlacklist')
      const result = await executeAchievementBlacklistCommand(
        deps(store, { render: async () => Buffer.alloc(1001) }),
        found?.rawArgs ?? '',
      )
      expect(result.kind).toBe('image')
    }
  })

  it('test_delete_without_ids_shows_usage', async () => {
    expect(await runText(new MemoryAchievementBlacklistStore(), 'del')).toContain('用法：/steam achievement_blacklist del')
  })

  it('test_unknown_subcommand_usage', async () => {
    expect(await runText(new MemoryAchievementBlacklistStore(), 'foo')).toContain('未知子命令')
  })
})
