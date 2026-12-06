/**
 * cordis `Context` / `Events` 的占位增量：由 ChatLuna v2 与 Koishi 兼容层提供的成员。
 *
 * 这些成员的真实声明在 `@chatluna/koishi-loader`、`@chatluna/tool` 等内测包里。本文件必须保持为
 * 模块文件（有顶层 import），`declare module 'cordis'` 才是对真实包的增量扩展而不是另起一份声明。
 *
 * 依据：
 *   - https://chatluna.chat/api/cordis/context.html        （ctx.command / bots / 定时器 / get）
 *   - https://chatluna.chat/architecture/chat-pipeline.html（chat/before-receive）
 *
 * 待办：内测依赖到位后删除本文件。标注“待远程确认”的成员，其形状来自官方文档的零散示例
 * 或现有插件源码，需在 Phase 0 远程验证中核对。
 */
import 'cordis'

declare module 'cordis' {
  /** 经 @chatluna/koishi-loader 桥接的 Koishi 风格会话。待远程确认字段。 */
  interface Session {
    platform: string
    selfId: string
    userId: string
    channelId: string
    guildId: string
    isDirect: boolean
    content: string
    messageId?: string
    username?: string
    author?: { id?: string; name?: string; avatar?: string; userId?: string; [key: string]: unknown }
    quote?: { userId?: string; [key: string]: unknown }
    bot: Bot
    send(content: MessageContent): Promise<string[]>
    [key: string]: unknown
  }

  type MessageContent = string | unknown[]

  /** 机器人实例（Satori）。待远程确认。 */
  interface Bot {
    platform: string
    selfId: string
    status?: number
    sendMessage(channelId: string, content: MessageContent, guildId?: string): Promise<string[]>
    [key: string]: unknown
  }

  interface Argv {
    session: Session
    args: unknown[]
    source?: string
    options: { [key: string]: unknown }
    rest?: string
    [key: string]: unknown
  }

  /** Koishi 风格指令对象。待远程确认。 */
  interface Command {
    config: Command.Config
    subcommand(decl: string, description?: string, config?: Command.Config): Command
    action(callback: (argv: Argv, ...args: unknown[]) => unknown): this
    alias(...names: string[]): this
    option(decl: string, description?: string, config?: unknown): this
    usage(text: string): this
    example(text: string): this
    [key: string]: unknown
  }

  namespace Command {
    interface Config {
      authority?: number
      hidden?: boolean
      [key: string]: unknown
    }
  }

  interface Context {
    /** 注册 Koishi 风格指令（经兼容层提供，需 inject 含 `koishi`）。 */
    command(decl: string, description?: string, config?: Command.Config): Command
    middleware(callback: (session: Session, next: () => unknown) => unknown, prepend?: boolean): () => void
    /** 当前在线的机器人实例。 */
    bots: Bot[]
    /** 定时器，随当前 fiber 回收；返回取消函数。 */
    setInterval(callback: (...args: unknown[]) => void, delay: number, ...args: unknown[]): () => void
    setTimeout(callback: (...args: unknown[]) => void, delay: number, ...args: unknown[]): () => void
    /** 读取可选服务，未就绪时返回 undefined。 */
    get(name: string): unknown
    /** 工具注册表（@chatluna/tool 提供）。仅在 inject 含 `tools` 时可用。 */
    tools?: ChatLunaToolsRegistry
  }

  interface Events {
    /** 消息进入系统后、激活判定之前串行触发。返回 true 丢弃消息，返回字符串改写文本，其余放行。 */
    'chat/before-receive'(session: Session): boolean | string | void
  }
}
