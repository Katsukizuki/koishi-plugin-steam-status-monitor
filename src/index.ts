/**
 * ChatLuna v2 插件入口。
 *
 * 只导出插件元数据与入口（name / inject / Config / apply），模块顶层不执行任何带副作用的操作。
 * 宿主相关的接线全部收口在 host/ 目录；业务逻辑在 domain / application / infrastructure。
 */
import type { Context } from 'cordis'
import type { Config as ConfigType } from './config.js'
import type {} from './host/koishiTypes.js'
import { createHostRuntime } from './host/createHostRuntime.js'
import { registerCommands } from './host/registerCommands.js'

export { Config } from './host/schema.js'

export const name = 'steam-status-monitor'

/**
 * `koishi` 提供指令、会话与机器人（经 @chatluna/koishi-loader 桥接），`database` 提供持久化，
 * `tools` 提供 AI 工具注册，`timer` 提供随 fiber 回收的定时器，`chat` 提供消息拦截事件；服务就绪后再创建运行时。
 */
export const inject = ['koishi', 'database', 'tools', 'timer', 'chat']

export function apply(ctx: Context, config: ConfigType): void {
  ctx.effect(async () => {
    const host = createHostRuntime({ ctx, config })
    let commands: ReturnType<typeof registerCommands> | null = null
    try {
      commands = registerCommands(ctx, host)
      await host.start()
    } catch (error) {
      host.logger.error(`steam-status-monitor 启动失败: ${error}`)
      await commands?.dispose()
      await host.stop()
      throw error
    }
    return async () => {
      try {
        await commands?.dispose()
      } finally {
        await host.stop()
      }
    }
  })
}
