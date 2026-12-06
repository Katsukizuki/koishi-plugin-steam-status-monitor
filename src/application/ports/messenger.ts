/**
 * 消息发送端口：应用层只认“把一段内容发到某个目标”。
 *
 * 宿主层把它接到 satori 的 bot.sendMessage；测试里换成记录调用的假实现。
 * 内容用结构化的元素列表表示，避免应用层依赖任何消息框架的类型。
 */

import type { NotifyTarget } from '../../domain/notifyTarget.js'

export type MessageElement =
  | { type: 'text'; text: string }
  | { type: 'image'; data: Buffer; mimeType?: string }

export interface Messenger {
  /**
   * 主动发送一条消息。失败时 reject（对应原实现里 send_message 抛异常，由通知管线重试）。
   */
  send(target: NotifyTarget, elements: readonly MessageElement[]): Promise<void>
}

export const text = (value: string): MessageElement => ({ type: 'text', text: value })
export const image = (data: Buffer, mimeType = 'image/png'): MessageElement => ({ type: 'image', data, mimeType })

/** 把元素列表压成一行文本，供日志与测试断言使用。 */
export function describeElements(elements: readonly MessageElement[]): string {
  return elements
    .map((element) => (element.type === 'text' ? element.text : `[image ${element.data.length}B]`))
    .join('')
}
