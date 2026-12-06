/**
 * `/steam BL` 的应用层命令辅助。
 *
 * 对应原插件 src/presentation/commands/ops.py 的 blacklist；这里只依赖一个窄设置存储，
 * 不读取事件对象。原始消息尾部必须由宿主传入，避免框架丢弃声明参数之外的 token。
 */
import { pyStr } from '../../domain/pyCompat.js'
import {
  FILTER_MODE_ALL,
  FILTER_MODE_BLACKLIST,
  FILTER_MODE_WHITELIST,
  addAppids,
  parseAppids,
  removeAppids,
} from '../../domain/monitoring/gameFilter.js'

export interface GameFilterSettings {
  gameFilterMode: unknown
  gameFilterIds: unknown
}

export interface GameBlacklistStore {
  read(): GameFilterSettings
  write(settings: GameFilterSettings): void | Promise<void>
}

const countIds = (value: string): number => value.split(',').filter((item) => item.trim()).length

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

/** 执行一次黑名单命令；只有实际配置变化时才调用一次 write。 */
export async function executeGameBlacklistCommand(store: GameBlacklistStore, rawArgs: string): Promise<string> {
  const tokens = pyStr(rawArgs ?? '').trim().split(/[,，\s]+/).filter(Boolean)
  const current = store.read()
  const mode = pyStr(current.gameFilterMode || FILTER_MODE_ALL)
  const currentIds = pyStr(current.gameFilterIds || '')
  const verb = (tokens[0] ?? '').toLowerCase()

  if (!tokens.length || ['list', 'ls', 'show', 'help'].includes(verb)) {
    const ids = currentIds.split(/[,，\s]+/).filter(Boolean)
    const lines = [`游戏过滤模式：${mode}`]
    lines.push(ids.length ? `过滤列表（${ids.length}）：${ids.join(', ')}` : '过滤列表为空。')
    lines.push(
      mode === FILTER_MODE_BLACKLIST
        ? '用法：/steam BL 730,431960 ｜ /steam BL del 730'
        : '提示：当前不是黑名单模式，发送 /steam BL <AppID> 会自动切换。',
    )
    return lines.join('\n')
  }

  const removing = ['del', 'delete', 'rm', 'remove'].includes(verb)
  const rawIds = removing ? tokens.slice(1) : tokens
  if (!rawIds.length) return '用法：/steam BL del 730,431960'

  const parsed = parseAppids(rawIds.join(' '))
  if (parsed.invalid.length) return invalidAppidMessage(parsed.invalid)
  if (!parsed.valid.length) return '没有可处理的 AppID。'

  if (removing) {
    const result = removeAppids(currentIds, parsed.valid)
    if (!result.removed.length) {
      return `以下 AppID 不在黑名单中：${result.missing.join(', ')}\n当前模式：${mode}`
    }
    await store.write({ gameFilterMode: mode, gameFilterIds: result.left })
    const lines = [`已从黑名单删除：${result.removed.join(', ')}（剩余 ${countIds(result.left)} 个）`]
    if (result.missing.length) lines.push(`不在名单中：${result.missing.join(', ')}`)
    lines.push(result.left || '黑名单已清空（仍为黑名单模式）。')
    return lines.join('\n')
  }

  const result = addAppids(currentIds, parsed.valid)
  const already = parsed.valid.filter((item) => !result.added.includes(item))
  const switched = mode !== FILTER_MODE_BLACKLIST
  if (result.added.length || switched) {
    await store.write({
      gameFilterMode: switched ? FILTER_MODE_BLACKLIST : mode,
      gameFilterIds: result.merged,
    })
  }

  const lines: string[] = []
  if (result.added.length) lines.push(`已加入黑名单：${result.added.join(', ')}（当前共 ${countIds(result.merged)} 个）`)
  if (already.length) lines.push(`已在黑名单中：${already.join(', ')}`)
  if (switched) {
    lines.push(`已自动切换过滤模式：${mode} → ${FILTER_MODE_BLACKLIST}（立即生效）`)
    if (mode === FILTER_MODE_WHITELIST) lines.push('注意：原白名单不再生效，除黑名单外的游戏都会播报。')
  }
  lines.push(result.merged || '黑名单为空。')
  return lines.join('\n')
}
