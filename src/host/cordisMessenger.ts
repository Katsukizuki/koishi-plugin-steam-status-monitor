/** Cordis/Satori 主动投递适配；业务层只看到 NotifyTarget 与 MessageElement。 */
import h from '@satorijs/element'
import type { Bot } from '@satorijs/core'
import type { Context } from 'cordis'
import type { Logger } from '../infrastructure/logging/logger.js'
import type { MessageElement, Messenger } from '../application/ports/messenger.js'
import type { NotifyTarget } from '../domain/notifyTarget.js'

export interface CordisMessengerOptions {
  ctx: Pick<Context, 'bots'>
  logger: Logger
}

export class CordisMessenger implements Messenger {
  private readonly options: CordisMessengerOptions

  constructor(options: CordisMessengerOptions) {
    this.options = options
  }

  async send(target: NotifyTarget, elements: readonly MessageElement[]): Promise<void> {
    const bots = this.options.ctx.bots
    const list = (Array.isArray(bots) ? bots : Object.values(bots)) as unknown as Bot[]
    const bot = list.find((candidate) => candidate.platform === target.platform && candidate.selfId === target.selfId)
    if (!bot) throw new Error(`机器人未找到: ${target.platform}:${target.selfId}`)
    const content = elements.map((element): h => {
      if (element.type === 'text') return h.text(element.text)
      return h.image(element.data, element.mimeType ?? 'image/png')
    })
    // Satori 4 的 channelId 已包含平台路由；第三个参数是 referrer，不是 guildId。
    await bot.sendMessage(target.channelId, content)
  }
}
