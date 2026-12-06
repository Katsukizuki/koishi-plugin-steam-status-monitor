/**
 * 测试共用的替身：按脚本返回的出站层、不等待的假时钟、把日志收进数组的 logger。
 *
 * 这里只放与具体模块无关的三样东西；各测试文件自己组织脚本与断言。任何用例都不触碰真实网络。
 */
import { vi } from 'vitest'
import { createAbortError } from '../../src/application/ports/clock.js'
import type { Clock } from '../../src/application/ports/clock.js'
import { pyStr } from '../../src/domain/pyCompat.js'
import type { HttpTransport, HttpRequest } from '../../src/infrastructure/http/client.js'
import type { Logger } from '../../src/infrastructure/logging/logger.js'

export interface ScriptedResponse {
  status?: number
  body?: string | Buffer | object
  /** 不返回响应，直接抛出这个错误。 */
  error?: Error
}

export interface ScriptedTransport {
  transport: HttpTransport
  /** 收到的请求，按先后顺序。 */
  requests: HttpRequest[]
}

/** 按脚本依次响应；脚本用完后的请求直接报错，这样多余的请求不会被悄悄吞掉。 */
export function createScriptedTransport(script: ScriptedResponse[] = []): ScriptedTransport {
  const requests: HttpRequest[] = []
  const transport: HttpTransport = {
    async request<T>(req: HttpRequest, signal?: AbortSignal) {
      requests.push(req)
      const next = script.shift()
      if (!next) throw new Error(`unexpected request #${requests.length}: ${req.url}`)
      if (signal?.aborted) throw createAbortError(signal.reason)
      if (next.error) throw next.error
      const raw = next.body
      const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : JSON.stringify(raw)
      // 二进制正文原样返回（不能过一遍 UTF-8 文本）；其余按文本 / JSON 处理
      const data =
        req.responseType === 'buffer'
          ? Buffer.isBuffer(raw)
            ? raw
            : Buffer.from(text)
          : req.responseType === 'json'
            ? JSON.parse(text)
            : text
      return { status: next.status ?? 200, headers: {}, data: data as T, url: req.url }
    },
  }
  return { transport, requests }
}

export function createFakeClock() {
  // 显式声明参数，mock.calls[i][0] 才是休眠毫秒数
  const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {})
  const clock: Clock = {
    nowSeconds: () => 0,
    nowMs: () => 0,
    monotonicMs: () => 0,
    nowDate: () => new Date(0),
    sleep,
  }
  return { clock, sleep }
}

export function createCapturingLogger() {
  const lines: string[] = []
  const push = (level: string, message: string, args: unknown[]) => {
    lines.push([level, message, ...args.map(pyStr)].join(' | '))
  }
  const logger: Logger = {
    debug: (message, ...args) => push('debug', message, args),
    info: (message, ...args) => push('info', message, args),
    warn: (message, ...args) => push('warn', message, args),
    error: (message, ...args) => push('error', message, args),
  }
  return { logger, lines }
}
