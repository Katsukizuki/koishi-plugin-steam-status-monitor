/**
 * ChatLuna v2 非公开包的占位类型声明（环境模块声明）。
 *
 * 用途：v2 处于封闭内测，`@chatluna/*` 2.x 不在公共 npm，本机在拿到内测依赖之前无法使用真实类型。
 * 本文件只覆盖 host/ 层实际用到的最小接口，写法依据官方文档：
 *   - https://chatluna.chat/api/cordis/schema.html    （@chatluna/schema 构造器与修饰器）
 *   - https://chatluna.chat/guide/extend/tools.html   （@chatluna/tool 的 defineTool）
 *
 * 待办：内测依赖到位后删除本文件，并修复 host/ 下随之暴露的类型错误。
 */

interface ChatLunaSchema<T = unknown> {
  /** 以函数形式调用：校验入参并补全默认值。 */
  (value?: unknown): T
  default(value: T): ChatLunaSchema<T>
  required(): ChatLunaSchema<T>
  description(text: string): this
  label(text: string): this
  role(role: string): this
  collapse(): this
  pattern(pattern: RegExp): this
  min(value: number): this
  max(value: number): this
  hidden(): this
}

type ChatLunaSchemaInput<T> = T extends ChatLunaSchema<infer U> ? U : never

type UnionToIntersection<U> = (U extends unknown ? (arg: U) => void : never) extends (arg: infer I) => void ? I : never

interface ChatLunaSchemaStatic {
  string(): ChatLunaSchema<string>
  number(): ChatLunaSchema<number>
  natural(): ChatLunaSchema<number>
  boolean(): ChatLunaSchema<boolean>
  const<T>(value: T): ChatLunaSchema<T>
  array<T>(inner: ChatLunaSchema<T>): ChatLunaSchema<T[]>
  dict<T>(inner: ChatLunaSchema<T>): ChatLunaSchema<Record<string, T>>
  object<T extends Record<string, ChatLunaSchema<unknown>>>(
    dict: T,
  ): ChatLunaSchema<{ [K in keyof T]: ChatLunaSchemaInput<T[K]> }>
  union<T extends readonly ChatLunaSchema<unknown>[]>(items: T): ChatLunaSchema<ChatLunaSchemaInput<T[number]>>
  union<T extends readonly (string | number | boolean | null | undefined)[]>(items: T): ChatLunaSchema<T[number]>
  intersect<T extends readonly ChatLunaSchema<unknown>[]>(
    items: T,
  ): ChatLunaSchema<UnionToIntersection<ChatLunaSchemaInput<T[number]>>>
  tuple<T extends readonly ChatLunaSchema<unknown>[]>(
    items: T,
  ): ChatLunaSchema<{ [K in keyof T]: ChatLunaSchemaInput<T[K]> }>
}

declare module '@chatluna/schema' {
  export const Schema: ChatLunaSchemaStatic
  export type Schema<T = unknown> = ChatLunaSchema<T>
}

/**
 * 工具调用的上下文，即 `run(args, call)` 的第二个参数。
 * 待远程确认：`actor` / `location` 的确切字段（依据现有插件源码的用法）。
 */
interface ChatLunaToolCallContext {
  actor?: { user?: string; platform?: string; [key: string]: unknown }
  location?: {
    platform?: string
    selfId?: string
    isDirect?: boolean
    guild?: string
    channel?: string
    [key: string]: unknown
  }
  signal?: AbortSignal
  [key: string]: unknown
}

interface ChatLunaToolDefinition {
  name: string
  description?: string
  args?: unknown
  traits?: {
    effect?: 'read' | 'write' | 'exec'
    parallel?: boolean
    timeout?: number
    background?: boolean
    [key: string]: unknown
  }
  permission?: string | ((args: unknown) => { name: string; target?: string; risk?: string })
  run?: (args: unknown, call: ChatLunaToolCallContext) => Promise<unknown> | unknown
  [key: string]: unknown
}

declare module '@chatluna/tool' {
  export function defineTool<T extends ChatLunaToolDefinition>(definition: T): T
  export type ToolCallContext = ChatLunaToolCallContext
}

/** 本地占位：真实环境由 @chatluna/chat 提供 chat/before-receive 事件类型。 */
declare module '@chatluna/chat' {}

/** `ctx.tools`（@chatluna/tool 提供的工具注册表）。 */
interface ChatLunaToolsRegistry {
  define(definition: ChatLunaToolDefinition): unknown
  [key: string]: unknown
}
