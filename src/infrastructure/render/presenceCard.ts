/**
 * 上线 / 下线状态卡：下载头像与头像框，生成 512×192 的 Discord 风格卡片。
 *
 * 对应原插件 src/presentation/renderers/presence_card.py。素材请求独立降级：
 * 头像或头像框任一失败都不阻断出图；头像缺失时先用内置默认头像，再交给卡片的占位图兜底。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pyStr, pyTruthy } from '../../domain/pyCompat.js'
import { formatPlayDuration } from '../../domain/format/status.js'
import type { PresenceKind } from '../../domain/monitoring/presence.js'
import type { MediaCache } from '../assets/media.js'
import {
  composeAvatarWithFrame,
  createSurface,
  drawVersionWatermark,
  loadLocalImage,
  toPng,
} from './canvas.js'
import { fallbackFont, type RenderResources } from './resources.js'
import { generateStatusCardSurface, PRESENCE_CARD_STYLE } from './statusCard.js'

/** 玩家名截断长度：新样式模块不做换行，名称过长会压到画布右缘。 */
export const MAX_NAME_CHARS = 12

/** 状态行文本：上线「已上线」；离线附本次在线时长（缺失则省略）。 */
export function buildStatusText(kind: PresenceKind, onlineMinutes: number | null | undefined): string {
  if (kind === 'online') return '已上线'
  if (onlineMinutes !== null && onlineMinutes !== undefined) {
    return `已离线 · 本次在线 ${formatPlayDuration(onlineMinutes)}`
  }
  return '已离线'
}

const pad2 = (value: number): string => String(value).padStart(2, '0')

/** 事件时间 → 当天 HH:MM；跨天补 MM-DD，跨年补 YYYY-MM-DD。无法解析时返回空串。 */
export function formatClock(eventTime: unknown, now: Date = new Date()): string {
  // Python int(None) / int('') 会抛错；Number(null) 却是 0，必须先排除空值
  if (eventTime === null || eventTime === undefined || eventTime === '') return ''
  let event: Date
  try {
    event = new Date(Math.trunc(Number(eventTime)) * 1000)
    if (!Number.isFinite(event.getTime())) return ''
  } catch {
    return ''
  }
  if (event.getFullYear() !== now.getFullYear()) {
    return `${event.getFullYear()}-${pad2(event.getMonth() + 1)}-${pad2(event.getDate())} ${pad2(event.getHours())}:${pad2(event.getMinutes())}`
  }
  if (event.getFullYear() !== now.getFullYear() || event.getMonth() !== now.getMonth() || event.getDate() !== now.getDate()) {
    return `${pad2(event.getMonth() + 1)}-${pad2(event.getDate())} ${pad2(event.getHours())}:${pad2(event.getMinutes())}`
  }
  return `${pad2(event.getHours())}:${pad2(event.getMinutes())}`
}

/** 详情行：在线开始 / 离线时间；时间缺失返回空串（不画该行）。 */
export function buildDetailText(kind: PresenceKind, eventTime: unknown, now: Date = new Date()): string {
  const clock = formatClock(eventTime, now)
  if (!clock) return ''
  return `${kind === 'online' ? '在线开始' : '离线时间'} ${clock}`
}

/** 名称缺失时回退完整 SteamID（不截断）；仅有名称时过长才截断。 */
export function fitUserName(name: string | null | undefined, steamid: string): string {
  const text = pyStr(name ?? '').trim()
  if (!text) return pyStr(steamid)
  const chars = Array.from(text)
  if (chars.length > MAX_NAME_CHARS) return `${chars.slice(0, MAX_NAME_CHARS - 1).join('')}…`
  return text
}

export interface PresenceCardInput {
  steamid: string
  playerName: string
  kind: PresenceKind
  avatarUrl?: string | null
  onlineMinutes?: number | null
  eventTime?: number | null
  version?: string | null
  resources: RenderResources
  media: Pick<MediaCache, 'getAvatarPath' | 'resolveAvatarFrame'>
  signal?: AbortSignal
}

/** 下载素材并生成上 / 下线状态卡，返回 PNG bytes。 */
export async function renderPresenceCard(input: PresenceCardInput): Promise<Buffer> {
  const { resources, media } = input
  const [avatarResult, frameResult] = await Promise.allSettled([
    media.getAvatarPath(input.steamid, input.avatarUrl ?? null, { signal: input.signal }),
    media.resolveAvatarFrame(input.steamid, { signal: input.signal }),
  ])
  let avatarPath = avatarResult.status === 'fulfilled' ? avatarResult.value : null
  const framePath = frameResult.status === 'fulfilled' ? frameResult.value : null
  if (avatarResult.status === 'rejected') resources.logger.warn(`[presence_card] 头像获取失败: ${avatarResult.reason}`)
  if (frameResult.status === 'rejected') resources.logger.warn(`[presence_card] 头像框获取失败: ${frameResult.reason}`)

  const fallbackAvatar = join(resources.imagesDir, 'unknown_avatar.jpg')
  if ((!avatarPath || !existsSync(avatarPath)) && existsSync(fallbackAvatar)) avatarPath = fallbackAvatar

  let effectiveAvatar: string | import('./canvas.js').Surface | null = avatarPath
  if (avatarPath && framePath) {
    try {
      const composed = await composeAvatarWithFrame(avatarPath, framePath)
      if (composed) effectiveAvatar = composed
    } catch (error) {
      resources.logger.warn(`[presence_card] 头像框合成失败: ${error}`)
    }
  }

  const boldFontPath = resources.boldFontPath
  const card = await generateStatusCardSurface({
    userName: fitUserName(input.playerName, input.steamid),
    statusText: buildStatusText(input.kind, input.onlineMinutes),
    gameName: '',
    avatarPath: effectiveAvatar,
    gameIconPath: null,
    statusOnline: input.kind === 'online',
    detailText: buildDetailText(input.kind, input.eventTime),
    style: PRESENCE_CARD_STYLE,
    resources,
  })
  let output = card
  if (pyTruthy(input.version)) {
    const size = 7 * PRESENCE_CARD_STYLE.supersample
    const font = resources.fonts.use(boldFontPath, size, true) ?? fallbackFont(size, true)
    output = drawVersionWatermark(card, pyStr(input.version), font)
  }
  return toPng(output)
}

/** 供测试与其它渲染器复用：头像素材是否可读。 */
export async function canLoadAvatar(path: string | null): Promise<boolean> {
  return (await loadLocalImage(path)) !== null
}

/** 创建一张透明画布（头像框合成测试用）。 */
export const transparentSurface = createSurface
