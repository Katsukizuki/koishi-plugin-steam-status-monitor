/**
 * 日志端口：业务代码只依赖这个接口，由宿主层接到 ctx.logger。
 */
import { pyStr } from '../../domain/pyCompat.js'
import { SecretRedactor } from './redact.js'

export interface Logger {
  debug(message: string, ...args: unknown[]): void
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
  error(message: string, ...args: unknown[]): void
}

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

const joinArgs = (message: string, args: readonly unknown[]): string =>
  args.length ? `${message} ${args.map((arg) => pyStr(arg)).join(' ')}` : message

/** 输出到指定流的简易日志器，供本地开发与测试使用。 */
export function createConsoleLogger(stream: { write(chunk: string): unknown } = process.stdout): Logger {
  const write = (level: string, message: string, args: readonly unknown[]) => {
    stream.write(`[steam-status-monitor][${level}] ${joinArgs(message, args)}\n`)
  }
  return {
    debug: (message, ...args) => write('debug', message, args),
    info: (message, ...args) => write('info', message, args),
    warn: (message, ...args) => write('warn', message, args),
    error: (message, ...args) => write('error', message, args),
  }
}

/** 输出前对消息与参数做脱敏的日志器。 */
export function createRedactingLogger(delegate: Logger, redactor: SecretRedactor): Logger {
  const redactArgs = (args: readonly unknown[]) => args.map((arg) => redactor.redact(arg))
  return {
    debug: (message, ...args) => delegate.debug(redactor.redact(message), ...redactArgs(args)),
    info: (message, ...args) => delegate.info(redactor.redact(message), ...redactArgs(args)),
    warn: (message, ...args) => delegate.warn(redactor.redact(message), ...redactArgs(args)),
    error: (message, ...args) => delegate.error(redactor.redact(message), ...redactArgs(args)),
  }
}

export { formatError } from './redact.js'
