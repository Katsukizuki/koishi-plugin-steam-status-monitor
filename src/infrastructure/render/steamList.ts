/**
 * Steam 玩家状态列表卡（steam_list.py 的 TypeScript 移植）。
 * 两种风格：新版 Steam 好友列表（分组横幅）与旧版实色卡片（含封面 / 群号 / 轮询信息）。
 */
import { join } from 'node:path'
import type { SKRSContext2D } from '@napi-rs/canvas'
import {
  applyMask,
  blend,
  createSurface,
  drawTextWithStroke,
  loadLocalImage,
  measureText,
  roundedMask,
  toPng,
  type RGB,
  type RGBA,
  type Surface,
} from './canvas.js'
import { fallbackFont, type RenderResources } from './resources.js'
import { renderGradientBg } from './gameCardShared.js'

export const WIDTH = 400
export const PARENT_AVATAR_SIZE = 72
export const MEMBER_AVATAR_SIZE = 50
export const MEMBER_AVATAR_X = 22
export const MEMBER_AVATAR_Y = 8
export const ROW_HEIGHT = 64
export const ROW_STEP = MEMBER_AVATAR_SIZE + 16
export const SECTION_HEADER_H = 64
export const SECTION_BOTTOM_PAD = 16
export const BG_COLOR: RGB = [30, 32, 36]
export const SEARCH_BAR_BG: RGB = [67, 73, 83]
export const SEARCH_TEXT_COLOR: RGB = [183, 204, 213]
export const SECTION_TITLE_COLOR: RGB = [197, 214, 212]
export const COUNT_COLOR: RGB = [103, 102, 92]
export const DIVIDER_COLOR: RGB = [51, 52, 57]
export const PARENT_NAME_COLOR: RGB = [109, 207, 246]
export const PARENT_STATUS_COLOR: RGB = [76, 145, 172]
export const SECTION_COUNT_X: Readonly<Record<string, number>> = { 在线好友: 115, 离线: 72 }
export const STATUS_COLORS: Readonly<Record<string, readonly [RGB, RGB]>> = {
  playing: [[227, 255, 194], [142, 190, 86]],
  online: [[109, 206, 245], [76, 145, 172]],
  busy: [[109, 206, 245], [76, 145, 172]],
  snooze: [[109, 206, 245], [76, 145, 172]],
  away: [[69, 119, 142], [54, 89, 105]],
  offline: [[150, 150, 151], [101, 101, 101]],
  error: [[215, 110, 110], [180, 90, 90]],
}

export const STEAM_BG_TOP: RGB = [44, 62, 80]
export const STEAM_BG_BOTTOM: RGB = [24, 32, 44]
export const CARD_BG: RGBA = [38, 44, 56, 230]
export const CARD_RADIUS = 12
export const COVER_LIST_W = 50
export const COVER_LIST_H = 75
export const AVATAR_SIZE = 72
export const AVATAR_RADIUS = 12
export const CARD_HEIGHT = 110
export const CARD_MARGIN = 18
export const CARD_GAP = 12

export interface SteamListUser {
  sid: string
  name?: string | null
  status: string
  avatarUrl?: string | null
  avatar?: Surface | null
  avatarFrame?: Surface | null
  game?: string | null
  gameid?: string | null
  playStr?: string | null
  lastlogoff?: unknown
  groupId?: string | null
  pollStr?: string | null
  cover?: Surface | null
}

export function getStatusColor(status: string): RGB {
  switch (status) {
    case 'playing': return [80, 220, 120]
    case 'online': return [80, 180, 255]
    case 'away':
    case 'snooze': return [178, 138, 255]
    case 'busy': return [255, 100, 100]
    case 'offline': return [255, 255, 255]
    default: return [180, 80, 80]
  }
}

export function getNameColor(status: string): RGB {
  switch (status) {
    case 'playing': return [227, 255, 194]
    case 'online': return [80, 180, 255]
    case 'away':
    case 'snooze': return [178, 138, 255]
    case 'busy': return [255, 100, 100]
    case 'offline': return [220, 220, 220]
    default: return [255, 120, 120]
  }
}

export function getStatusText(status: string): string {
  switch (status) {
    case 'playing': return '正在游戏'
    case 'online': return '在线'
    case 'away': return '离开'
    case 'snooze': return '打盹'
    case 'busy': return '忙碌'
    case 'offline': return '离线'
    default: return '异常'
  }
}

export function fitText(ctx: SKRSContext2D, text: unknown, font: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  const value = String(text ?? '')
  if (measureText(ctx, value, Number.parseFloat(font)).width <= maxWidth) return value
  const chars = Array.from(value)
  let low = 0
  let high = chars.length
  while (low < high) {
    const mid = Math.trunc((low + high + 1) / 2)
    if (measureText(ctx, `${chars.slice(0, mid).join('')}…`, Number.parseFloat(font)).width <= maxWidth) low = mid
    else high = mid - 1
  }
  return `${chars.slice(0, low).join('')}…`
}

/** 旧版卡片的状态色左→右渐变叠加层。 */
export function makeStatusGradient(width: number, height: number, color: RGB, status: string): Surface | null {
  if (status === 'offline') return null
  const surface = createSurface(width, height)
  const image = surface.ctx.createImageData(width, height)
  const stopX = Math.trunc(width * 0.7)
  for (let x = 0; x < stopX; x++) {
    const alpha = Math.trunc(77 * (1 - x / stopX))
    if (alpha <= 0) continue
    for (let y = 0; y < height; y++) {
      const offset = (y * width + x) * 4
      image.data[offset] = color[0]
      image.data[offset + 1] = color[1]
      image.data[offset + 2] = color[2]
      image.data[offset + 3] = alpha
    }
  }
  surface.ctx.putImageData(image, 0, 0)
  return applyMask(surface, roundedMask(width, height, CARD_RADIUS).canvas)
}

async function asset(resources: RenderResources, name: string): Promise<Surface | null> {
  const image = await loadLocalImage(join(resources.imagesDir, name))
  if (!image) return null
  const surface = createSurface(image.width, image.height)
  surface.ctx.drawImage(image, 0, 0)
  return surface
}

function resize(source: Surface, width: number, height: number): Surface {
  const result = createSurface(width, height)
  result.ctx.drawImage(source.canvas, 0, 0, width, height)
  return result
}

interface ListFonts {
  name: string
  title: string
  search: string
  status: string
  count: string
  parentName: string
  parentSub: string
  extra: string
}

function listFonts(resources: RenderResources): ListFonts {
  const font = (size: number, bold = false): string =>
    resources.fonts.use(bold ? resources.boldFontPath : resources.regularFontPath, size, bold) ?? fallbackFont(size, bold)
  return {
    name: font(20, true),
    title: font(22),
    search: font(20),
    status: font(18),
    count: font(18),
    parentName: font(20, true),
    parentSub: font(18),
    extra: font(14),
  }
}

/** 异步版本单独实现，避免在同步绘制函数里加载图片。 */
async function buildParentStatus(resources: RenderResources, fonts: ListFonts, name: string, sub: string, avatar: Surface | null): Promise<Surface> {
  let canvas = await asset(resources, 'parent_status.png')
  if (!canvas) {
    canvas = createSurface(WIDTH, 120)
    canvas.ctx.fillStyle = 'rgb(39,79,96)'
    canvas.ctx.fillRect(0, 0, WIDTH, 120)
  } else canvas = resize(canvas, WIDTH, 120)
  const effectiveAvatar = avatar ?? (await asset(resources, 'unknown_avatar.jpg'))
  if (effectiveAvatar) blend(canvas, resize(effectiveAvatar, PARENT_AVATAR_SIZE, PARENT_AVATAR_SIZE), 16, 120 - 16 - PARENT_AVATAR_SIZE)
  const textX = 16 + PARENT_AVATAR_SIZE + 16
  const fittedName = fitText(canvas.ctx, name, fonts.parentName, WIDTH - textX - 12)
  const fittedSub = fitText(canvas.ctx, sub, fonts.parentSub, WIDTH - textX - 12)
  drawTextWithStroke(canvas.ctx, fittedName, textX, 44, { font: fonts.parentName, fill: PARENT_NAME_COLOR })
  drawTextWithStroke(canvas.ctx, fittedSub, textX, 68, { font: fonts.parentSub, fill: PARENT_STATUS_COLOR })
  return canvas
}

function buildSearchBar(resources: RenderResources, fonts: ListFonts, icon: Surface | null): Surface {
  const canvas = createSurface(WIDTH, 50)
  canvas.ctx.fillStyle = `rgb(${SEARCH_BAR_BG[0]},${SEARCH_BAR_BG[1]},${SEARCH_BAR_BG[2]})`
  canvas.ctx.fillRect(0, 0, WIDTH, 50)
  drawTextWithStroke(canvas.ctx, '好友', 24, 10, { font: fonts.search, fill: SEARCH_TEXT_COLOR })
  if (icon) blend(canvas, icon, WIDTH - icon.width, 0)
  void resources
  return canvas
}

function buildFriendRow(resources: RenderResources, user: SteamListUser, fonts: ListFonts, icons: { busy: Surface | null; snooze: Surface | null }): Surface {
  const canvas = createSurface(WIDTH, ROW_HEIGHT)
  canvas.ctx.fillStyle = `rgb(${BG_COLOR[0]},${BG_COLOR[1]},${BG_COLOR[2]})`
  canvas.ctx.fillRect(0, 0, WIDTH, ROW_HEIGHT)
  const [nameColor, statusColor] = STATUS_COLORS[user.status] ?? STATUS_COLORS.error!
  const rawName = String(user.name || '')
  const displayName = rawName && rawName !== user.sid ? rawName : '未知玩家'
  const right2 = user.status === 'playing' && user.playStr ? String(user.playStr) : ''
  const iconReserve = user.status === 'busy' || user.status === 'snooze' ? 30 : 0
  const nameX = MEMBER_AVATAR_X + MEMBER_AVATAR_SIZE + 18
  const nameText = fitText(canvas.ctx, displayName, fonts.name, WIDTH - nameX - 12 - iconReserve)
  drawTextWithStroke(canvas.ctx, nameText, nameX, 12, { font: fonts.name, fill: nameColor })
  if (user.status === 'busy' || user.status === 'snooze') {
    const icon = user.status === 'busy' ? icons.busy : icons.snooze
    if (icon) {
      const nameWidth = Math.trunc(measureText(canvas.ctx, nameText, Number.parseFloat(fonts.name)).width)
      const iconX = MEMBER_AVATAR_X + MEMBER_AVATAR_SIZE + 16 + nameWidth + (user.status === 'busy' ? 4 : 8)
      blend(canvas, icon, iconX, 18)
    }
  }
  let statusText: string
  if (user.status === 'playing') statusText = String(user.game || '未知游戏')
  else if (user.status === 'offline') statusText = String(user.playStr || '离线')
  else if (user.status === 'error') statusText = String(user.playStr || '获取失败')
  else statusText = ({ online: '在线', away: '离开', snooze: '打盹', busy: '忙碌' } as Record<string, string>)[user.status] ?? '在线'
  const statusX = MEMBER_AVATAR_X + MEMBER_AVATAR_SIZE + 16
  if (right2) {
    const rightWidth = measureText(canvas.ctx, right2, Number.parseFloat(fonts.extra)).width
    drawTextWithStroke(canvas.ctx, right2, WIDTH - rightWidth - 12, 36, { font: fonts.extra, fill: COUNT_COLOR })
    statusText = fitText(canvas.ctx, statusText, fonts.status, WIDTH - statusX - rightWidth - 24)
  }
  drawTextWithStroke(canvas.ctx, statusText, statusX, 36, { font: fonts.status, fill: statusColor })
  if (user.avatar) blend(canvas, applyMask(resize(user.avatar, MEMBER_AVATAR_SIZE, MEMBER_AVATAR_SIZE), roundedMask(MEMBER_AVATAR_SIZE, MEMBER_AVATAR_SIZE, 8).canvas), MEMBER_AVATAR_X, MEMBER_AVATAR_Y)
  if (user.avatarFrame) {
    const size = MEMBER_AVATAR_SIZE + 8
    blend(canvas, resize(user.avatarFrame, size, size), MEMBER_AVATAR_X - (size - MEMBER_AVATAR_SIZE) / 2, MEMBER_AVATAR_Y - (size - MEMBER_AVATAR_SIZE) / 2)
  }
  void resources
  return canvas
}

function buildSection(title: string, rows: Surface[], fonts: ListFonts, showCount: boolean): Surface {
  const canvas = createSurface(WIDTH, SECTION_HEADER_H + ROW_STEP * rows.length + SECTION_BOTTOM_PAD)
  canvas.ctx.fillStyle = `rgb(${BG_COLOR[0]},${BG_COLOR[1]},${BG_COLOR[2]})`
  canvas.ctx.fillRect(0, 0, canvas.width, canvas.height)
  drawTextWithStroke(canvas.ctx, title, 22, 22, { font: fonts.title, fill: SECTION_TITLE_COLOR })
  if (showCount) {
    const x = SECTION_COUNT_X[title] ?? 22 + measureText(canvas.ctx, title, Number.parseFloat(fonts.title)).width + 8
    drawTextWithStroke(canvas.ctx, `(${rows.length})`, x, 25, { font: fonts.count, fill: COUNT_COLOR })
  }
  for (const [index, row] of rows.entries()) blend(canvas, row, 0, SECTION_HEADER_H + ROW_STEP * index)
  return canvas
}

export async function renderSteamStyleSurface(
  users: readonly SteamListUser[],
  resources: RenderResources,
  options: { parentName?: string; parentSub?: string; parentAvatar?: Surface | null } = {},
): Promise<Surface> {
  const fonts = listFonts(resources)
  const defaultAvatar = await asset(resources, 'unknown_avatar.jpg')
  const gaming = users.filter((user) => user.status === 'playing')
  const online = users.filter((user) => ['online', 'busy', 'snooze', 'away'].includes(user.status))
  const order: Record<string, number> = { online: 0, busy: 1, snooze: 2, away: 3 }
  online.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9))
  const offline = users.filter((user) => user.status === 'offline')
  const error = users.filter((user) => !['playing', 'online', 'busy', 'snooze', 'away', 'offline'].includes(user.status))
  const icons = { busy: await asset(resources, 'busy.png'), snooze: await asset(resources, 'zzz_online.png') }
  const row = (user: SteamListUser) => buildFriendRow(resources, { ...user, avatar: user.avatar ?? defaultAvatar }, fonts, icons)
  const banner = await buildParentStatus(resources, fonts, options.parentName ?? 'Steam 状态监控', options.parentSub ?? `监控中 · ${users.length} 位玩家`, options.parentAvatar ?? null)
  const search = buildSearchBar(resources, fonts, await asset(resources, 'friends_search.png'))
  const sections: Surface[] = []
  if (gaming.length) sections.push(buildSection('游戏中', gaming.map(row), fonts, false))
  if (online.length) sections.push(buildSection('在线好友', online.map(row), fonts, true))
  if (offline.length) sections.push(buildSection('离线', offline.map(row), fonts, true))
  if (error.length) sections.push(buildSection('异常', error.map(row), fonts, true))
  const height = banner.height + search.height + sections.reduce((sum, section) => sum + section.height, 0)
  const canvas = createSurface(WIDTH, height)
  canvas.ctx.fillStyle = `rgb(${BG_COLOR[0]},${BG_COLOR[1]},${BG_COLOR[2]})`
  canvas.ctx.fillRect(0, 0, WIDTH, height)
  blend(canvas, banner, 0, 0)
  blend(canvas, search, 0, banner.height)
  let y = banner.height + search.height
  for (const [index, section] of sections.entries()) {
    blend(canvas, section, 0, y)
    y += section.height
    if (index < sections.length - 1) {
      canvas.ctx.fillStyle = `rgb(${DIVIDER_COLOR[0]},${DIVIDER_COLOR[1]},${DIVIDER_COLOR[2]})`
      canvas.ctx.fillRect(0, y - 1, WIDTH, 2)
    }
  }
  return canvas
}

export async function renderCardStyleSurface(users: readonly SteamListUser[], resources: RenderResources): Promise<Surface> {
  const font = (size: number, bold = false): string =>
    resources.fonts.use(bold ? resources.boldFontPath : resources.regularFontPath, size, bold) ?? fallbackFont(size, bold)
  const titleFont = font(28)
  const nameFont = font(22)
  const gameFont = font(18)
  const smallFont = font(14)
  const defaultAvatar = await asset(resources, 'unknown_avatar.jpg')
  const width = 600
  const height = CARD_MARGIN + users.length * (CARD_HEIGHT + CARD_GAP) + CARD_MARGIN + 50
  const canvas = renderGradientBg(width, height, STEAM_BG_TOP, STEAM_BG_BOTTOM)
  const title = 'Steam 玩家状态列表'
  const titleWidth = measureText(canvas.ctx, title, Number.parseFloat(titleFont)).width
  drawTextWithStroke(canvas.ctx, title, Math.trunc((width - titleWidth) / 2), 12, { font: titleFont, fill: [255, 255, 255] })
  for (const [index, user] of users.entries()) {
    const top = CARD_MARGIN + index * (CARD_HEIGHT + CARD_GAP) + 50
    const card = createSurface(width - 2 * CARD_MARGIN, CARD_HEIGHT)
    card.ctx.fillStyle = `rgba(${CARD_BG[0]},${CARD_BG[1]},${CARD_BG[2]},${CARD_BG[3] / 255})`
    card.ctx.beginPath()
    card.ctx.roundRect(0, 0, card.width, card.height, CARD_RADIUS)
    card.ctx.fill()
    const gradient = makeStatusGradient(card.width, card.height, getStatusColor(user.status), user.status)
    if (gradient) blend(card, gradient, 0, 0)
    const avatar = user.avatar ?? defaultAvatar
    if (avatar) {
      blend(card, applyMask(resize(avatar, AVATAR_SIZE, AVATAR_SIZE), roundedMask(AVATAR_SIZE, AVATAR_SIZE, AVATAR_RADIUS).canvas), 18, Math.trunc((CARD_HEIGHT - AVATAR_SIZE) / 2))
      if (user.avatarFrame) {
        const size = AVATAR_SIZE + 12
        blend(card, resize(user.avatarFrame, size, size), 18 - (size - AVATAR_SIZE) / 2, Math.trunc((CARD_HEIGHT - AVATAR_SIZE) / 2) - (size - AVATAR_SIZE) / 2)
      }
    }
    const nameX = 18 + AVATAR_SIZE + 18
    const nameY = 18
    drawTextWithStroke(card.ctx, String(user.name || ''), nameX, nameY, { font: nameFont, fill: user.status === 'playing' ? [227, 255, 194] : getNameColor(user.status) })
    const statusY = nameY + 28
    let infoY = statusY
    if (user.status === 'playing') {
      drawTextWithStroke(card.ctx, `正在玩：${user.game}`, nameX, statusY, { font: gameFont, fill: [131, 175, 80] })
      infoY = statusY + 26
      drawTextWithStroke(card.ctx, `时长：${user.playStr}`, nameX, infoY, { font: smallFont, fill: [180, 220, 180] })
    } else if (['online', 'away', 'snooze', 'busy'].includes(user.status)) {
      drawTextWithStroke(card.ctx, getStatusText(user.status), nameX, statusY, { font: gameFont, fill: getStatusColor(user.status) })
    } else if (user.status === 'offline' && user.playStr) {
      drawTextWithStroke(card.ctx, '离线', nameX, statusY, { font: gameFont, fill: [255, 255, 255] })
      infoY = statusY + 26
      drawTextWithStroke(card.ctx, String(user.playStr), nameX, infoY, { font: smallFont, fill: [180, 180, 180] })
    } else if (user.status === 'error') {
      drawTextWithStroke(card.ctx, '异常', nameX, statusY, { font: gameFont, fill: [255, 120, 120] })
      infoY = statusY + 26
      drawTextWithStroke(card.ctx, String(user.playStr), nameX, infoY, { font: smallFont, fill: [255, 120, 120] })
    }
    const sidY = infoY + 22
    if (user.groupId) drawTextWithStroke(card.ctx, `群: ${user.groupId} | ${user.sid}`, nameX, sidY, { font: smallFont, fill: [120, 140, 160] })
    if (user.pollStr) drawTextWithStroke(card.ctx, user.pollStr, nameX, sidY + 18, { font: smallFont, fill: [100, 120, 140] })
    if (user.cover) {
      const cx = card.width - COVER_LIST_W - 18
      const cy = Math.trunc((CARD_HEIGHT - COVER_LIST_H) / 2)
      card.ctx.strokeStyle = 'rgba(255,255,255,0.7)'
      card.ctx.lineWidth = 2
      card.ctx.strokeRect(cx - 2, cy - 2, COVER_LIST_W + 4, COVER_LIST_H + 4)
      blend(card, resize(user.cover, COVER_LIST_W, COVER_LIST_H), cx, cy)
    }
    blend(canvas, card, CARD_MARGIN, top)
  }
  const onlineCount = users.filter((user) => ['playing', 'online', 'away', 'snooze', 'busy'].includes(user.status)).length
  drawTextWithStroke(canvas.ctx, `在线: ${onlineCount} / 总数: ${users.length}`, width - 220, height - 36, { font: smallFont, fill: [180, 220, 255] })
  return canvas
}

export interface SteamListRenderInput {
  users: readonly SteamListUser[]
  resources: RenderResources
  steamStyle?: boolean
  parentName?: string
  parentSub?: string
  parentAvatar?: Surface | null
}

export async function renderSteamListSurface(input: SteamListRenderInput): Promise<Surface> {
  return input.steamStyle
    ? renderSteamStyleSurface(input.users, input.resources, { parentName: input.parentName, parentSub: input.parentSub, parentAvatar: input.parentAvatar })
    : renderCardStyleSurface(input.users, input.resources)
}

export async function renderSteamListImage(input: SteamListRenderInput): Promise<Buffer> {
  return toPng(await renderSteamListSurface(input))
}
