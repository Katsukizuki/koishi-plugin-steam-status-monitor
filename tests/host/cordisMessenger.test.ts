import { describe, expect, it, vi } from 'vitest'
import { CordisMessenger } from '../../src/host/cordisMessenger.js'
import { image, text } from '../../src/application/ports/messenger.js'
import type { Context } from 'cordis'

describe('CordisMessenger', () => {
  it('selects the exact platform and selfId bot and sends PNG elements', async () => {
    const sendMessage = vi.fn(async (_channelId: string, _content: unknown[]) => [])
    const wrong = { platform: 'other', selfId: 'bot', sendMessage: vi.fn() }
    const bot = { platform: 'test', selfId: 'bot', sendMessage }
    const messenger = new CordisMessenger({ ctx: { bots: [wrong, bot] } as unknown as Context, logger: { debug() {}, info() {}, warn() {}, error() {} } })
    await messenger.send({ platform: 'test', selfId: 'bot', channelId: '123', guildId: 'g1' }, [text('hello'), image(Buffer.from('png'))])
    expect(wrong.sendMessage).not.toHaveBeenCalled()
    expect(sendMessage).toHaveBeenCalledTimes(1)
    const [channelId, content] = sendMessage.mock.calls[0]!
    expect(channelId).toBe('123')
    expect(content[0]).toMatchObject({ type: 'text', attrs: { content: 'hello' } })
    expect(content[1]).toMatchObject({ type: 'img', attrs: { src: 'data:image/png;base64,cG5n' } })
  })

  it('rejects when the target bot is unavailable', async () => {
    const messenger = new CordisMessenger({ ctx: { bots: [] } as unknown as Context, logger: { debug() {}, info() {}, warn() {}, error() {} } })
    await expect(messenger.send({ platform: 'test', selfId: 'bot', channelId: '123', guildId: null }, [text('x')])).rejects.toThrow('机器人未找到')
  })
})
