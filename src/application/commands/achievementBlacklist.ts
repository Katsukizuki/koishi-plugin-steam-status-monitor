/**
 * `/steam achievement_blacklist` 的 host 无关命令辅助。
 *
 * 对应原插件 src/presentation/commands/achievement_admin.py。存储、游戏名查询、
 * 运行时缓存清理与图片渲染都通过窄接口注入；本文件不修改成就服务或存储实现。
 */
import { pyInt, pyStr } from '../../domain/pyCompat.js'
import { parseAppids } from '../../domain/monitoring/gameFilter.js'
import type { BlacklistEntry } from '../achievements/blacklistStore.js'

const PAGE_SIZE = 20
const USAGE =
  '用法：/steam achievement_blacklist [list [text]] ｜ ' +
  '/steam achievement_blacklist names ｜ ' +
  '/steam achievement_blacklist del 730,570 ｜ ' +
  '/steam achievement_blacklist del all'
const HINT = '提示：删除单个用 del <AppID>；清空全部用 del all；补全游戏名用 names。'

const REASON_LABELS: Readonly<Record<string, string>> = {
  no_stats: '无成就统计',
  fetch_failed_10x: '当天失败10次',
  manual: '手动添加',
  legacy: '历史遗留',
}

export interface AchievementBlacklistStorePort {
  listEntries(): readonly (readonly [string, BlacklistEntry])[]
  remove(appids: readonly string[]): { removed: string[]; missing: string[] }
  clear(): number
  updateNames(mapping: ReadonlyMap<string, unknown> | Record<string, unknown>): number
}

export interface AchievementBlacklistCommandDeps {
  store: AchievementBlacklistStorePort
  fetchNames?(appids: readonly string[]): Promise<ReadonlyMap<string, unknown> | Record<string, unknown>>
  purge?(appids: readonly string[]): void | Promise<void>
  render?(entries: readonly (readonly [string, {
    game_name?: unknown
    added_at?: unknown
    reason?: unknown
    source?: unknown
  }])[]): Buffer | Promise<Buffer>
}

export type AchievementBlacklistCommandResult =
  | { kind: 'text'; text: string }
  | { kind: 'image'; data: Buffer }

function reasonLabel(reason: unknown): string {
  const key = pyStr(reason ?? '')
  return REASON_LABELS[key] ?? (key || '未知原因')
}

function formatTime(stamp: unknown): string {
  const value = pyInt(stamp ?? 0) ?? 0
  if (value <= 0) return '时间未知'
  const date = new Date(value * 1000)
  if (!Number.isFinite(date.getTime())) return '时间未知'
  const pad = (part: number): string => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function safeName(name: unknown): string {
  const text = pyStr(name ?? '').replace(/\s+/g, ' ').trim().replace(/\|/g, '／')
  if (!text) return '名称未知'
  const chars = Array.from(text)
  return chars.length <= 40 ? text : `${chars.slice(0, 39).join('')}…`
}

function renderTextList(entries: readonly (readonly [string, BlacklistEntry])[], requestedPage: number): string {
  if (!entries.length) return `成就黑名单为空。\n${USAGE}\n${HINT}`
  const total = entries.length
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const page = Math.max(1, Math.min(requestedPage, pages))
  const start = (page - 1) * PAGE_SIZE
  const lines = [`成就黑名单（共 ${total} 条，第 ${page}/${pages} 页）`]
  for (let index = start; index < Math.min(start + PAGE_SIZE, total); index++) {
    const [appid, meta] = entries[index]!
    lines.push(`${index + 1}. ${appid} | ${safeName(meta.gameName)} | ${formatTime(meta.addedAt)} | ${reasonLabel(meta.reason)}`)
  }
  if (pages > 1) {
    const nextPage = page < pages ? page + 1 : 1
    lines.push(`翻页：/steam achievement_blacklist list ${nextPage}`)
  }
  lines.push(HINT)
  return lines.join('\n')
}

function invalidAppidMessage(invalid: readonly string[]): string {
  const steamids = invalid.filter((token) => /^[0-9]{17}$/.test(token))
  const others = invalid.filter((token) => !steamids.includes(token))
  const lines: string[] = []
  if (others.length) {
    lines.push(`无法识别为 AppID：${others.join(', ')}`)
    lines.push('AppID 应为 1–10 位纯数字（如 730）。')
  }
  if (steamids.length) {
    lines.push(`${steamids.join(', ')} 是 SteamID64，不是游戏 AppID。`)
    lines.push('请填写商店链接中的 AppID，如 store.steampowered.com/app/730 → 730。')
  }
  return lines.join('\n')
}

/** 执行一次成就黑名单命令；返回结构化文本或图片，由宿主决定如何发送。 */
export async function executeAchievementBlacklistCommand(
  deps: AchievementBlacklistCommandDeps,
  rawArgs: string,
): Promise<AchievementBlacklistCommandResult> {
  const tokens = pyStr(rawArgs ?? '').trim().split(/[,，\s]+/).filter(Boolean)
  const verb = (tokens[0] ?? '').toLowerCase()

  if (!tokens.length || ['list', 'ls', 'show'].includes(verb)) {
    const rest = tokens.slice(1)
    const textMode = rest.some((token) => token.toLowerCase() === 'text')
    let page = 1
    for (const token of rest) {
      if (token.toLowerCase() === 'text') continue
      if (!/^\d+$/.test(token)) return { kind: 'text', text: `页码应为正整数。\n${USAGE}` }
      page = Number(token)
    }
    const entries = deps.store.listEntries()
    if (textMode || !entries.length) return { kind: 'text', text: renderTextList(entries, page) }
    if (!deps.render) return { kind: 'text', text: renderTextList(entries, page) }
    try {
      const renderEntries = entries.map(([appid, meta]) => [appid, {
        game_name: meta.gameName,
        added_at: meta.addedAt,
        reason: meta.reason,
        source: meta.source,
      }] as const)
      return { kind: 'image', data: await deps.render(renderEntries) }
    } catch {
      return { kind: 'text', text: `图片渲染失败，已退回文本输出：\n${renderTextList(entries, page)}` }
    }
  }

  if (['names', 'name', 'refresh', '补名'].includes(verb)) {
    const entries = deps.store.listEntries()
    const missing = entries.filter(([, meta]) => !pyStr(meta.gameName ?? '').trim()).map(([appid]) => appid)
    if (!missing.length) return { kind: 'text', text: `成就黑名单共 ${entries.length} 条，全部已有游戏名，无需补全。` }
    if (!deps.fetchNames) return { kind: 'text', text: '当前运行环境不支持批量查询游戏名。' }
    let names: ReadonlyMap<string, unknown> | Record<string, unknown>
    try {
      names = await deps.fetchNames(missing)
    } catch {
      return { kind: 'text', text: '查询 Steam 商店失败，请稍后重试。' }
    }
    const filled = deps.store.updateNames(names)
    const remaining = deps.store.listEntries().filter(([, meta]) => !pyStr(meta.gameName ?? '').trim()).length
    const lines = [`已补全 ${filled} 条游戏名（本次尝试 ${missing.length} 条）。`]
    lines.push(
      remaining
        ? `仍有 ${remaining} 条未查到，可能是已下架、AppID 无效或商店接口暂时不可用，可稍后再执行一次。`
        : '所有条目均已有游戏名。',
    )
    lines.push('可发送 /steam achievement_blacklist 查看最新表格。')
    return { kind: 'text', text: lines.join('\n') }
  }

  if (['del', 'delete', 'rm', 'remove'].includes(verb)) {
    const targets = tokens.slice(1)
    if (!targets.length) return { kind: 'text', text: '用法：/steam achievement_blacklist del 730,570 ｜ /steam achievement_blacklist del all' }
    if (targets.some((token) => token.toLowerCase() === 'all')) {
      if (targets.length > 1) return { kind: 'text', text: 'del all 不能与其他 AppID 同时使用，已取消本次操作。' }
      const appids = deps.store.listEntries().map(([appid]) => appid)
      const removedCount = deps.store.clear()
      await deps.purge?.(appids)
      if (!removedCount) return { kind: 'text', text: '成就黑名单已经为空。' }
      return {
        kind: 'text',
        text: `已清空成就黑名单，共移除 ${removedCount} 条。\n相关游戏会在下一次成就查询（通常为下次开始游玩）时重新尝试。`,
      }
    }

    const parsed = parseAppids(targets.join(' '))
    if (parsed.invalid.length) return { kind: 'text', text: invalidAppidMessage(parsed.invalid) }
    if (!parsed.valid.length) return { kind: 'text', text: '没有可处理的 AppID。' }
    const result = deps.store.remove(parsed.valid)
    const remaining = deps.store.listEntries().length
    if (result.removed.length) await deps.purge?.(result.removed)
    if (!result.removed.length) {
      return { kind: 'text', text: `以下 AppID 不在成就黑名单中：${result.missing.join(', ')}\n当前共 ${remaining} 条。\n${HINT}` }
    }
    const lines = [`已从成就黑名单删除：${result.removed.join(', ')}（剩余 ${remaining} 条）`]
    if (result.missing.length) lines.push(`不在名单中：${result.missing.join(', ')}`)
    lines.push('已同步清理失败计数与成就详情缓存；相关游戏会在下次成就查询时重新尝试。')
    lines.push(HINT)
    return { kind: 'text', text: lines.join('\n') }
  }

  return { kind: 'text', text: `未知子命令。\n${USAGE}` }
}
