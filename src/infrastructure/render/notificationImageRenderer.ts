/**
 * 通知图片接线：把通知队列的宽松字典转成各类卡片的强类型输入。
 * 对应 notification_tracking.py 的 _render_notification_image；所有素材失败都降级，不阻断文本发送。
 */
import { pyStr, pyTruthy } from '../../domain/pyCompat.js'
import type { MediaCache } from '../assets/media.js'
import type { RenderResources } from './resources.js'
import { renderGameStart } from './gameStart.js'
import { renderGameEnd } from './gameEnd.js'
import { renderPresenceCard } from './presenceCard.js'
import { renderOwnedGameWithMedia } from './ownedGame.js'
import { renderOwnedGamesBatchWithMedia } from './ownedGamesBatch.js'
import type { NotificationItem } from '../../application/state/notificationItem.js'

export interface NotificationImageRendererDeps {
  resources: RenderResources
  media: Pick<
    MediaCache,
    'getAvatarPath' | 'resolveAvatarFrame' | 'getCoverPath' | 'getHorizontalCoverPath'
  >
  steam: {
    getGameNames(gameid: unknown, fallbackName?: string | null): Promise<{ zh: string; en: string }>
    getGameOnlineCount(gameid: unknown): Promise<number | null>
  }
  superpowerOf?: (steamid: string) => string | null
  version?: string | null
  compactCoverConcurrency?: number
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}

const DEFAULT_END_TIP = "你已经和椅子合为一体，成为传说中的'椅子精'了喵！"
const pad2 = (value: number): string => String(value).padStart(2, '0')
const nullableString = (value: unknown): string | null => {
  const text = pyStr(value ?? '').trim()
  return text || null
}
const nullableNumber = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

export class NotificationImageRenderer {
  private readonly deps: NotificationImageRendererDeps

  constructor(deps: NotificationImageRendererDeps) {
    this.deps = deps
  }

  async render(item: NotificationItem): Promise<Buffer | null> {
    try {
      const { resources, media } = this.deps
      const sid = pyStr(item.sid)
      const playerName = pyStr(item.name ?? sid)
      const gameid = item.gameid
      const gameName = pyStr(item.game || '未知游戏')
      if (item.type === 'online' || item.type === 'offline') {
        return await renderPresenceCard({
          steamid: sid,
          playerName,
          kind: item.type,
          avatarUrl: nullableString(item.avatarUrl),
          onlineMinutes: nullableNumber(item.onlineMinutes),
          eventTime: nullableNumber(item.eventTime),
          version: this.deps.version,
          resources,
          media,
        })
      }
      if (item.type === 'owned_batch') {
        const items = Array.isArray(item.items) ? item.items.map((entry) => record(entry)) : []
        return await renderOwnedGamesBatchWithMedia({
          steamid: sid,
          playerName,
          avatarUrl: nullableString(item.avatarUrl),
          items,
          page: Number(item.page) || 1,
          pages: Number(item.pages) || 1,
          ownedCount: Number(item.ownedCount) || 0,
          addedCount: Number(item.addedCount) || items.length,
          addedAt: item.addedAt,
          pageSize: Number(item.pageSize) || 0,
          coverConcurrency: this.deps.compactCoverConcurrency,
          version: this.deps.version,
          resources,
          media,
        })
      }
      if (item.type === 'owned') {
        if (!pyTruthy(item.render ?? true)) return null
        return await renderOwnedGameWithMedia({
          steamid: sid,
          playerName,
          gameName,
          avatarUrl: nullableString(item.avatarUrl),
          appid: gameid,
          ownedCount: Number(item.ownedCount) || 0,
          cardData: record(item.cardData),
          addedAt: item.addedAt,
          version: this.deps.version,
          resources,
          media,
        })
      }
      const names = await this.deps.steam.getGameNames(gameid, gameName)
      const [avatar, frame, vertical, horizontal, onlineCount] = await Promise.allSettled([
        media.getAvatarPath(sid, nullableString(record(item.status).avatarfull ?? record(item.status).avatar ?? item.avatarUrl)),
        media.resolveAvatarFrame(sid),
        media.getCoverPath(pyStr(gameid), names.en || gameName, { appid: gameid }),
        media.getHorizontalCoverPath(pyStr(gameid), { appid: gameid }),
        item.type === 'start' ? this.deps.steam.getGameOnlineCount(gameid) : Promise.resolve(null),
      ])
      const value = <T>(result: PromiseSettledResult<T>): T | null => result.status === 'fulfilled' ? result.value : null
      if (item.type === 'start') {
        return await renderGameStart({
          playerName,
          avatarPath: value(avatar),
          avatarFramePath: value(frame),
          gameName: names.zh || gameName,
          coverPath: value(vertical),
          horizontalCoverPath: value(horizontal),
          superpower: this.deps.superpowerOf?.(sid) ?? null,
          onlineCount: value(onlineCount),
          gameId: gameid,
          version: this.deps.version,
          resources,
        })
      }
      const quitTime = Number(item.quitTime)
      const end = Number.isFinite(quitTime) ? new Date(quitTime * 1000) : new Date()
      const endTimeStr = `${end.getFullYear()}-${pad2(end.getMonth() + 1)}-${pad2(end.getDate())} ${pad2(end.getHours())}:${pad2(end.getMinutes())}`
      return await renderGameEnd({
        playerName,
        avatarPath: value(avatar),
        avatarFramePath: value(frame),
        gameName: names.zh || gameName,
        coverPath: value(vertical),
        horizontalCoverPath: value(horizontal),
        endTimeStr,
        tipText: pyStr(item.tipText || DEFAULT_END_TIP),
        durationHours: Math.max(0, Number(item.durationMin) || 0) / 60,
        resources,
      })
    } catch (error) {
      this.deps.resources.logger.error(`[通知图片] 渲染失败 (${item.type}, ${pyStr(item.name)}): ${error}`)
      return null
    }
  }
}
