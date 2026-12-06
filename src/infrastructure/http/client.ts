/**
 * 统一的出站 HTTP 客户端（Node http/https）。
 *
 * 需要 http / https / socks5 代理与自定义 PEM CA 两项能力，所以不使用宿主自带的服务：
 * - 代理：`http(s)://` 走 HttpsProxyAgent，`socks5(h)://` / `socks4(a)://` 走 SocksProxyAgent；
 * - 自定义 CA：以请求选项传入，直连、HTTP 代理、SOCKS 代理三种情况下都会进入目的地的 TLS 握手；
 *   始终保持 TLS 校验开启。
 *
 * 与 httpx 的对应关系：
 * - `timeoutMs` 是整体超时（连接 + 读取）；
 * - 默认不跟随重定向（httpx 的默认行为），需要时显式打开 `followRedirects`；
 * - 连接池上限 20、保活 10，对应原商店连接池的 max_connections=20 / max_keepalive=10。
 */
import http from 'node:http'
import https from 'node:https'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { SocksProxyAgent } from 'socks-proxy-agent'
import { formatError } from '../logging/redact.js'
import { createAbortError } from '../../application/ports/clock.js'

export type HttpErrorKind =
  | 'invalid-url'
  | 'proxy'
  | 'timeout'
  | 'too-large'
  | 'invalid-json'
  | 'network'
  | 'aborted'

export class HttpError extends Error {
  /** Node 底层错误码（如 ECONNREFUSED），仅网络类错误携带。 */
  code?: string

  constructor(
    readonly kind: HttpErrorKind,
    message: string,
    options?: { cause?: unknown; code?: string },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'HttpError'
    if (options?.code) this.code = options.code
  }
}

export interface HttpRequest {
  url: string
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'HEAD'
  headers?: Record<string, string>
  body?: string | Uint8Array | null
  /** 整体超时（毫秒）。 */
  timeoutMs: number
  /** 是否跟随 3xx 重定向，默认否。 */
  followRedirects?: boolean
  /** 跟随重定向的最大次数，默认 20。 */
  maxRedirects?: number
  /** 响应体上限（字节）。声明或实际超过即中止。 */
  maxBytes?: number
  /** 响应体形态，默认 buffer。 */
  responseType?: 'buffer' | 'text' | 'json'
}

export interface HttpResponse<T = unknown> {
  status: number
  /** 键统一小写；重复的头以 ", " 连接。 */
  headers: Record<string, string>
  data: T
  /** 经过重定向后的最终地址。 */
  url: string
}

export interface HttpClientOptions {
  /** 代理地址，如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080。 */
  proxyUrl?: string | null
  /** PEM 格式 CA 文件路径；文件不存在时抛错，不静默回退。 */
  caFile?: string | null
}

/** 客户端依赖的最小出站接口。HttpClient 满足它；测试里换成按脚本返回的假实现，不触碰真实网络。 */
export interface HttpTransport {
  request<T = unknown>(req: HttpRequest, signal?: AbortSignal): Promise<HttpResponse<T>>
}

const POOL_OPTIONS = { keepAlive: true, maxSockets: 20, maxFreeSockets: 10 } as const
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const SOCKS_PROTOCOLS = new Set(['socks:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:'])
const PROXY_PROTOCOLS = new Set(['http:', 'https:', ...SOCKS_PROTOCOLS])
const TIMEOUT = Symbol('timeout')
const TOO_LARGE = Symbol('too-large')

/** 读取 PEM 文件；路径不存在或不是文件时抛错。`~` 会按用户主目录展开。 */
export function loadCaCertificates(caFile: string): Buffer[] {
  const raw = caFile.trim()
  const expanded = raw.startsWith('~') ? raw.replace(/^~(?=$|[\\/])/, homedir()) : raw
  const path = isAbsolute(expanded) ? resolve(expanded) : resolve(process.cwd(), expanded)
  let isFile = false
  try {
    isFile = statSync(path).isFile()
  } catch {
    isFile = false
  }
  if (!isFile) throw new Error(`自定义 CA 文件不存在: ${path}`)
  return [readFileSync(path)]
}

/** 解析代理地址；协议不受支持时抛出不含原始地址的 HttpError（地址里可能带认证信息）。 */
export function parseProxyUrl(proxyUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(proxyUrl.trim())
  } catch {
    throw new HttpError('proxy', '代理地址格式无效')
  }
  if (!PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new HttpError('proxy', `不支持的代理协议: ${parsed.protocol}`)
  }
  return parsed
}

export function isSocksProxy(protocol: string): boolean {
  return SOCKS_PROTOCOLS.has(protocol)
}

function decodeText(buffer: Buffer, contentType: string | undefined): string {
  const match = /charset\s*=\s*"?([\w-]+)"?/i.exec(contentType ?? '')
  const charset = match?.[1]?.toLowerCase()
  if (!charset || charset === 'utf-8' || charset === 'utf8') return buffer.toString('utf8')
  try {
    return new TextDecoder(charset).decode(buffer)
  } catch {
    return buffer.toString('utf8')
  }
}

export class HttpClient implements HttpTransport {
  private readonly agents = new Map<'http:' | 'https:', http.Agent>()
  private readonly proxy: URL | null
  private readonly ca: Buffer[] | undefined

  constructor(options: HttpClientOptions = {}) {
    this.proxy = options.proxyUrl && options.proxyUrl.trim() ? parseProxyUrl(options.proxyUrl) : null
    this.ca = options.caFile && options.caFile.trim() ? loadCaCertificates(options.caFile) : undefined
  }

  get proxyProtocol(): string | null {
    return this.proxy?.protocol ?? null
  }

  /** 是否配置了自定义 CA。 */
  get hasCustomCa(): boolean {
    return this.ca !== undefined
  }

  /** 释放连接池。插件卸载时调用。 */
  destroy(): void {
    for (const agent of this.agents.values()) agent.destroy()
    this.agents.clear()
  }

  private agentFor(protocol: 'http:' | 'https:'): http.Agent {
    const cached = this.agents.get(protocol)
    if (cached) return cached
    let agent: http.Agent
    if (!this.proxy) {
      agent = protocol === 'https:' ? new https.Agent(POOL_OPTIONS) : new http.Agent(POOL_OPTIONS)
    } else if (isSocksProxy(this.proxy.protocol)) {
      agent = new SocksProxyAgent(this.proxy.href, POOL_OPTIONS)
    } else if (this.proxy.protocol === 'https:') {
      agent = new HttpsProxyAgent(this.proxy.href as `https://${string}`, POOL_OPTIONS)
    } else {
      agent = new HttpsProxyAgent(this.proxy.href as `http://${string}`, POOL_OPTIONS)
    }
    this.agents.set(protocol, agent)
    return agent
  }

  async request<T = unknown>(req: HttpRequest, signal?: AbortSignal): Promise<HttpResponse<T>> {
    let current: HttpRequest = req
    let redirects = 0
    const maxRedirects = req.maxRedirects ?? 20
    for (;;) {
      const response = await this.once<T>(current, signal)
      const location = response.headers.location
      if (!req.followRedirects || !REDIRECT_STATUSES.has(response.status) || !location) return response
      if (redirects >= maxRedirects) throw new HttpError('network', '重定向次数过多')
      const nextUrl = new URL(location, current.url).toString()
      const dropBody =
        response.status === 303 || ((response.status === 301 || response.status === 302) && current.method === 'POST')
      current = dropBody
        ? { ...current, url: nextUrl, method: 'GET', body: null }
        : { ...current, url: nextUrl }
      redirects += 1
    }
  }

  private once<T>(req: HttpRequest, external: AbortSignal | undefined): Promise<HttpResponse<T>> {
    return new Promise<HttpResponse<T>>((resolve, reject) => {
      let target: URL
      try {
        target = new URL(req.url)
      } catch {
        reject(new HttpError('invalid-url', '无效的请求地址'))
        return
      }
      if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        reject(new HttpError('invalid-url', `不支持的协议: ${target.protocol}`))
        return
      }
      if (external?.aborted) {
        reject(createAbortError(external.reason))
        return
      }

      const controller = new AbortController()
      const onExternalAbort = () => controller.abort(external?.reason)
      external?.addEventListener('abort', onExternalAbort, { once: true })
      const deadline = setTimeout(() => controller.abort(TIMEOUT), req.timeoutMs)
      const cleanup = () => {
        clearTimeout(deadline)
        external?.removeEventListener('abort', onExternalAbort)
      }
      const toError = (err: unknown): Error => {
        if (controller.signal.aborted) {
          if (controller.signal.reason === TIMEOUT) return new HttpError('timeout', '请求超时')
          if (controller.signal.reason === TOO_LARGE) {
            return new HttpError('too-large', `响应体超过上限 ${req.maxBytes} 字节`)
          }
          return createAbortError(external?.reason)
        }
        const code = (err as NodeJS.ErrnoException | null)?.code
        return new HttpError('network', formatError(err), { cause: err, code })
      }

      const transport = target.protocol === 'https:' ? https : http
      const headers: Record<string, string> = { ...req.headers }
      let body: Buffer | null = null
      if (req.body !== undefined && req.body !== null) {
        body = typeof req.body === 'string' ? Buffer.from(req.body, 'utf8') : Buffer.from(req.body)
        const hasLength = Object.keys(headers).some((name) => name.toLowerCase() === 'content-length')
        if (!hasLength) headers['Content-Length'] = String(body.length)
      }
      const options: https.RequestOptions = {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || undefined,
        path: `${target.pathname}${target.search}`,
        method: req.method ?? 'GET',
        headers,
        agent: this.agentFor(target.protocol),
        signal: controller.signal,
      }
      if (target.protocol === 'https:' && this.ca) {
        options.ca = this.ca
        options.rejectUnauthorized = true
      }

      const request = transport.request(options)
      request.on('response', (res) => {
        const responseHeaders: Record<string, string> = {}
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          const key = res.rawHeaders[i]!.toLowerCase()
          const value = res.rawHeaders[i + 1]!
          responseHeaders[key] = responseHeaders[key] === undefined ? value : `${responseHeaders[key]}, ${value}`
        }
        const finish = (err: Error) => {
          cleanup()
          if (err) reject(err)
        }
        const maxBytes = req.maxBytes
        if (maxBytes !== undefined) {
          const declared = Number(responseHeaders['content-length'])
          if (Number.isFinite(declared) && declared > maxBytes) {
            const tooLarge = new HttpError('too-large', `响应体超过上限 ${maxBytes} 字节`)
            res.destroy()
            request.destroy()
            controller.abort(TOO_LARGE)
            finish(tooLarge)
            return
          }
        }

        const chunks: Buffer[] = []
        let received = 0
        res.on('data', (chunk: Buffer) => {
          if (maxBytes === undefined) {
            chunks.push(chunk)
            return
          }
          received += chunk.length
          if (received > maxBytes) {
            const tooLarge = new HttpError('too-large', `响应体超过上限 ${maxBytes} 字节`)
            res.destroy()
            request.destroy()
            controller.abort(TOO_LARGE)
            finish(tooLarge)
            return
          }
          chunks.push(chunk)
        })
        res.on('error', (err) => finish(toError(err)))
        res.on('end', () => {
          cleanup()
          const buffer = Buffer.concat(chunks)
          try {
            const type = req.responseType ?? 'buffer'
            let data: unknown
            if (type === 'text') {
              data = decodeText(buffer, responseHeaders['content-type'])
            } else if (type === 'json') {
              let text: string
              try {
                text = decodeText(buffer, responseHeaders['content-type'])
                data = JSON.parse(text)
              } catch (err) {
                throw new HttpError('invalid-json', `JSON解析失败: ${formatError(err)}`, { cause: err })
              }
            } else {
              data = buffer
            }
            resolve({ status: res.statusCode ?? 0, headers: responseHeaders, data: data as T, url: req.url })
          } catch (err) {
            reject(err)
          }
        })
      })
      request.on('error', (err) => {
        cleanup()
        reject(toError(err))
      })
      if (body) request.write(body)
      request.end()
    })
  }
}
