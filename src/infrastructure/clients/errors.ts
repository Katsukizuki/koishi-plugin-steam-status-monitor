/**
 * 外部价格 / 商店 provider 的结构化错误，以及 Steam 商店、ITAD 两个客户端共用的小工具。
 *
 * ProviderError 对应原插件的 src/infrastructure/clients/errors.py。其余是把 httpx 的行为
 * （raise_for_status、response.json()）与“中止”显式还原出来的辅助函数：Python 靠异常的类型分流，
 * 这里同样用带类型信息的错误对象，供 classifySteamStoreError / ItadClient.providerError 识别。
 */
import { createAbortError, isAbortError } from '../../application/ports/clock.js'
import { pyStr } from '../../domain/pyCompat.js'
import { pyTypeName } from '../../domain/pyRepr.js'
import { HttpError } from '../http/client.js'

export interface ProviderErrorOptions {
  /** 上游 HTTP 状态码；与状态码无关的错误为 null。 */
  statusCode?: number | null
  retryable?: boolean
}

/** 可安全传递到应用层的外部服务错误。message 为空时用 code 顶替。 */
export class ProviderError extends Error {
  readonly code: string
  readonly statusCode: number | null
  readonly retryable: boolean

  constructor(code: string, message = '', options: ProviderErrorOptions = {}) {
    super(message || code)
    this.name = 'ProviderError'
    this.code = code
    this.statusCode = options.statusCode ?? null
    this.retryable = options.retryable ?? false
  }
}

/** HTTP 非 2xx 响应，对应 httpx `response.raise_for_status()` 抛出的 HTTPStatusError。 */
export class HttpStatusError extends Error {
  readonly status: number

  constructor(status: number) {
    super(`HTTP ${status}`)
    this.name = 'HttpStatusError'
    this.status = status
  }
}

/** 对应 Python 的 json.JSONDecodeError（ValueError 的子类）。 */
export class JSONDecodeError extends SyntaxError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'JSONDecodeError'
  }
}

/** httpx `response.raise_for_status()`：2xx 之外一律抛错。 */
export function raiseForStatus(response: { status: number }): void {
  if (response.status < 200 || response.status > 299) throw new HttpStatusError(response.status)
}

/** httpx `response.json()`：解析失败抛 ValueError 的子类 JSONDecodeError。 */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new JSONDecodeError(errorText(error), { cause: error })
  }
}

/** Python `str(e)`：异常取 message，其余按 str() 规则。 */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : pyStr(error)
}

/** Python `type(e).__name__`。只给类型名、不带 message：httpx 的 message 里有完整 URL，可能带 key。 */
export function errorTypeName(error: unknown): string {
  if (error instanceof Error) return error.constructor?.name || error.name || 'Error'
  return pyTypeName(error)
}

/**
 * 中止不是一种“失败分类”：传输层给的已经是 AbortError（或 aborted 类的 HttpError）就原样抛出，
 * 否则在调用方确已中止时把底层错误换成 AbortError，让重试与分类逻辑都按它识别。
 */
export function rethrowIfAborted(error: unknown, signal?: AbortSignal): void {
  if (isAbortError(error)) throw error
  if (error instanceof HttpError && error.kind === 'aborted') throw error
  if (signal?.aborted) throw createAbortError(signal.reason)
}

/** Python `raise X from error`：给新建的错误挂上 cause，排障时能看到底层原因。 */
export function withCause<T extends Error>(error: T, cause: unknown): T {
  error.cause = cause
  return error
}
