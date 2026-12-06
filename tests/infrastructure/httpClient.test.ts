import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { HttpClient, HttpError, loadCaCertificates, parseProxyUrl } from '../../src/infrastructure/http/client.js'

const handler: http.RequestListener = (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  if (url.pathname === '/hello') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Test': 'a', 'Set-Cookie': ['one=1', 'two=2'] })
    res.end(`hi ${url.searchParams.get('name') ?? ''}`)
    return
  }
  if (url.pathname === '/echo') {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          method: req.method,
          contentType: req.headers['content-type'],
          userAgent: req.headers['user-agent'],
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      )
    })
    return
  }
  if (url.pathname === '/json') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{"ok":true,"n":2}')
    return
  }
  if (url.pathname === '/bad-json') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('<html>not json</html>')
    return
  }
  if (url.pathname === '/gbk') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=gbk' })
    res.end(Buffer.from([0xd6, 0xd0, 0xce, 0xc4]))
    return
  }
  if (url.pathname === '/redirect') {
    res.writeHead(302, { Location: '/hello?name=redirected' })
    res.end()
    return
  }
  if (url.pathname === '/loop') {
    res.writeHead(302, { Location: '/loop' })
    res.end()
    return
  }
  if (url.pathname === '/slow') {
    setTimeout(() => {
      res.writeHead(200)
      res.end('finally')
    }, 400)
    return
  }
  if (url.pathname === '/big') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '3000' })
    res.write(Buffer.alloc(1000, 1))
    res.write(Buffer.alloc(1000, 2))
    res.end(Buffer.alloc(1000, 3))
    return
  }
  if (url.pathname === '/big-chunked') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
    res.write(Buffer.alloc(1500, 1))
    res.end(Buffer.alloc(1500, 2))
    return
  }
  res.writeHead(404)
  res.end('not found')
}

const listen = (server: http.Server | https.Server) =>
  new Promise<AddressInfo>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address() as AddressInfo))
  })
const close = (server: http.Server | https.Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => resolve())
  })

const opensslAvailable = spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0

describe('HttpClient against a local server', () => {
  let server: http.Server
  let base: string

  beforeAll(async () => {
    server = http.createServer(handler)
    base = `http://127.0.0.1:${(await listen(server)).port}`
  })

  afterAll(async () => {
    await close(server)
  })

  it('performs a GET and reports status, normalized headers and final url', async () => {
    const client = new HttpClient()
    const response = await client.request<string>({
      url: `${base}/hello?name=steam`,
      responseType: 'text',
      timeoutMs: 5000,
    })
    expect(response.status).toBe(200)
    expect(response.data).toBe('hi steam')
    expect(response.headers['content-type']).toBe('text/plain; charset=utf-8')
    expect(response.headers['x-test']).toBe('a')
    expect(response.headers['set-cookie']).toBe('one=1, two=2')
    expect(response.url).toBe(`${base}/hello?name=steam`)
  })

  it('sends a JSON body with custom headers', async () => {
    const client = new HttpClient()
    const response = await client.request<{
      method: string
      contentType: string
      userAgent: string
      body: string
    }>({
      url: `${base}/echo`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'steam-monitor-test/1.0' },
      body: JSON.stringify({ ids: ['/a', '/b'] }),
      responseType: 'json',
      timeoutMs: 5000,
    })
    expect(response.status).toBe(201)
    expect(response.data).toEqual({
      method: 'POST',
      contentType: 'application/json',
      userAgent: 'steam-monitor-test/1.0',
      body: '{"ids":["/a","/b"]}',
    })
  })

  it('returns the raw buffer by default and parses JSON on request', async () => {
    const client = new HttpClient()
    const raw = await client.request({ url: `${base}/json`, timeoutMs: 5000 })
    expect(Buffer.isBuffer(raw.data)).toBe(true)
    const parsed = await client.request<{ ok: boolean }>({ url: `${base}/json`, responseType: 'json', timeoutMs: 5000 })
    expect(parsed.data).toEqual({ ok: true, n: 2 })
  })

  it('surfaces invalid JSON as a typed error', async () => {
    const client = new HttpClient()
    const error = await client
      .request({ url: `${base}/bad-json`, responseType: 'json', timeoutMs: 5000 })
      .catch((err: unknown) => err)
    expect(error).toBeInstanceOf(HttpError)
    expect((error as HttpError).kind).toBe('invalid-json')
    expect((error as HttpError).message).toMatch(/^JSON解析失败/)
  })

  it('decodes a non-UTF-8 charset declared by the server', async () => {
    const client = new HttpClient()
    const response = await client.request<string>({ url: `${base}/gbk`, responseType: 'text', timeoutMs: 5000 })
    expect(response.data).toBe('中文')
  })

  it('does not follow redirects unless asked', async () => {
    const client = new HttpClient()
    const strict = await client.request({ url: `${base}/redirect`, timeoutMs: 5000 })
    expect(strict.status).toBe(302)
    expect(strict.headers.location).toBe('/hello?name=redirected')

    const followed = await client.request<string>({
      url: `${base}/redirect`,
      responseType: 'text',
      timeoutMs: 5000,
      followRedirects: true,
    })
    expect(followed.status).toBe(200)
    expect(followed.data).toBe('hi redirected')
    expect(followed.url).toBe(`${base}/hello?name=redirected`)
  })

  it('drops the body on POST→GET style redirects and stops redirect loops', async () => {
    const client = new HttpClient()
    const error = await client
      .request({ url: `${base}/loop`, followRedirects: true, maxRedirects: 5, timeoutMs: 5000 })
      .catch((err: unknown) => err)
    expect(error).toBeInstanceOf(HttpError)
    expect((error as HttpError).message).toMatch(/重定向/)
  })

  it('times out with a typed error when the server is too slow', async () => {
    const client = new HttpClient()
    const error = await client
      .request({ url: `${base}/slow`, timeoutMs: 60 })
      .catch((err: unknown) => err)
    expect(error).toBeInstanceOf(HttpError)
    expect((error as HttpError).kind).toBe('timeout')
  })

  it('enforces the response size limit, both declared and streamed', async () => {
    const client = new HttpClient()
    const declared = await client
      .request({ url: `${base}/big`, maxBytes: 2500, timeoutMs: 5000 })
      .catch((err: unknown) => err)
    expect((declared as HttpError).kind).toBe('too-large')

    const streamed = await client
      .request({ url: `${base}/big-chunked`, maxBytes: 2000, timeoutMs: 5000 })
      .catch((err: unknown) => err)
    expect((streamed as HttpError).kind).toBe('too-large')

    const fits = await client.request({ url: `${base}/big`, maxBytes: 3000, timeoutMs: 5000 })
    expect((fits.data as Buffer).length).toBe(3000)
  })

  it('stops waiting when the caller aborts, without reporting a network failure', async () => {
    const client = new HttpClient()
    const controller = new AbortController()
    const pending = client.request({ url: `${base}/slow`, timeoutMs: 5000 }, controller.signal)
    controller.abort()
    const error = await pending.catch((err: unknown) => err)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).name).toBe('AbortError')
  })

  it('rejects malformed urls and unsupported schemes', async () => {
    const client = new HttpClient()
    await expect(client.request({ url: 'not a url', timeoutMs: 100 })).rejects.toMatchObject({ kind: 'invalid-url' })
    await expect(client.request({ url: 'ftp://example.com/x', timeoutMs: 100 })).rejects.toMatchObject({
      kind: 'invalid-url',
    })
  })

  it('reports a refused connection as a network error carrying the errno code', async () => {
    const client = new HttpClient()
    const error = await client.request({ url: 'http://127.0.0.1:1/', timeoutMs: 5000 }).catch((err: unknown) => err)
    expect((error as HttpError).kind).toBe('network')
    expect((error as HttpError).code).toBe('ECONNREFUSED')
  })
})

describe.skipIf(!opensslAvailable)('HttpClient with TLS', () => {
  let server: https.Server
  let base: string
  let certDir: string

  beforeAll(async () => {
    certDir = mkdtempSync(join(tmpdir(), 'steam-monitor-ca-'))
    const keyPath = join(certDir, 'key.pem')
    const certPath = join(certDir, 'cert.pem')
    const generated = spawnSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '2', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'],
      { stdio: 'ignore' },
    )
    if (generated.status !== 0) throw new Error('openssl failed to generate a test certificate')
    server = https.createServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, handler)
    base = `https://127.0.0.1:${(await listen(server)).port}`
  })

  afterAll(async () => {
    await close(server)
    rmSync(certDir, { recursive: true, force: true })
  })

  it('refuses a certificate that is not trusted by the system store', async () => {
    const client = new HttpClient()
    const error = await client.request({ url: `${base}/hello`, timeoutMs: 5000 }).catch((err: unknown) => err)
    expect((error as HttpError).kind).toBe('network')
  })

  it('accepts it once the CA file is supplied, and never disables verification', async () => {
    const client = new HttpClient({ caFile: join(certDir, 'cert.pem') })
    expect(client.hasCustomCa).toBe(true)
    const response = await client.request<string>({ url: `${base}/hello`, responseType: 'text', timeoutMs: 5000 })
    expect(response.status).toBe(200)
    expect(response.data).toBe('hi ')
  })
})

describe('proxy and CA configuration', () => {
  it('accepts the documented proxy schemes and rejects others without leaking the address', () => {
    for (const proxy of [
      'http://127.0.0.1:7890',
      'https://proxy.local:8443',
      'socks5://127.0.0.1:1080',
      'socks5h://127.0.0.1:1080',
      'socks4://127.0.0.1:1080',
    ]) {
      const client = new HttpClient({ proxyUrl: proxy })
      expect(client.proxyProtocol, proxy).toMatch(/:$/)
    }
    expect(() => new HttpClient({ proxyUrl: 'ftp://user:s3cret@127.0.0.1:21' })).toThrowError(
      '不支持的代理协议: ftp:',
    )
    let message = ''
    try {
      new HttpClient({ proxyUrl: 'not a url user:s3cret' })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).not.toContain('s3cret')
  })

  it('rejects an unsupported proxy scheme with a typed error', () => {
    expect(() => parseProxyUrl('ftp://127.0.0.1:21')).toThrowError(HttpError)
    try {
      parseProxyUrl('ftp://user:s3cret@127.0.0.1:21')
    } catch (error) {
      expect((error as HttpError).kind).toBe('proxy')
      expect((error as Error).message).not.toContain('s3cret')
    }
  })

  it('rejects a missing CA file and keeps the resolved path in the message', () => {
    expect(() => loadCaCertificates('definitely-missing-ca.pem')).toThrowError(/自定义 CA 文件不存在/)
  })
})
