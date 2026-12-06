import { describe, expect, it } from 'vitest'
import { SecretRedactor, formatError, redactSensitive } from '../../src/infrastructure/logging/redact.js'
import { createConsoleLogger, createRedactingLogger, type Logger } from '../../src/infrastructure/logging/logger.js'

function createCapturingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = []
  const push = (level: string, message: string, args: unknown[]) => {
    lines.push([level, message, ...args].join(' | '))
  }
  return {
    lines,
    logger: {
      debug: (message, ...args) => push('debug', message, args),
      info: (message, ...args) => push('info', message, args),
      warn: (message, ...args) => push('warn', message, args),
      error: (message, ...args) => push('error', message, args),
    },
  }
}

describe('redactSensitive (ported from test_logging_network.py)', () => {
  it('redacts query keys, proxy credentials and registered secrets', () => {
    const redactor = new SecretRedactor()
    redactor.register('private-api-key')
    const message =
      'https://user:password@example.com/path?key=private-api-key&token=token-value private-api-key'

    const redacted = redactor.redact(message)

    expect(redacted).not.toContain('password')
    expect(redacted).not.toContain('private-api-key')
    expect(redacted).not.toContain('token-value')
    expect(redacted).toContain('******')
    expect(redacted).toBe('https://******:******@example.com/path?key=******&token=****** ******')
  })

  it('masks every sensitive query parameter name, case-insensitively', () => {
    // `api-key=` 是相对原正则的加固：原写法 `api_?key` 只认下划线，会漏掉连字符。
    expect(redactSensitive('https://a.b/c?api_key=1&apikey=2&api-key=3&access_token=4&secret=5&password=6&ok=7')).toBe(
      'https://a.b/c?api_key=******&apikey=******&api-key=******&access_token=******&secret=******&password=******&ok=7',
    )
    expect(redactSensitive('GET /x?KEY=zzz&other=1')).toBe('GET /x?KEY=******&other=1')
  })

  it('masks bearer tokens', () => {
    expect(redactSensitive('Authorization: Bearer abc.def.ghi')).toBe('Authorization: Bearer ******')
    expect(redactSensitive('authorization=Bearer xyz, next')).toBe('authorization=Bearer ****** next')
  })

  it('masks credentials embedded in a longer message, keeping host and port', () => {
    expect(redactSensitive('failed for socks5://user:pw@127.0.0.1:1080 after retry')).toBe(
      'failed for socks5://******:******@127.0.0.1:1080 after retry',
    )
  })

  it('leaves URLs without credentials alone', () => {
    const url = 'https://example.com/path?q=a@b.com#frag'
    expect(redactSensitive(url)).toBe(url)
    expect(redactSensitive('https://example.com/@handle')).toBe('https://example.com/@handle')
  })

  it('replaces longer registered secrets first', () => {
    expect(redactSensitive('abcdef abc', ['abc', 'abcdef'])).toBe('****** ******')
    expect(redactSensitive('value=abc', ['abc'])).toBe('value=******')
  })

  it('formats non-string input the Python way', () => {
    expect(redactSensitive(null)).toBe('None')
    expect(redactSensitive(123)).toBe('123')
    expect(redactSensitive(new Error('x?key=leak'))).toBe('Error: x?key=******')
  })
})

describe('SecretRedactor', () => {
  it('only registers truthy values of length 4 or more', () => {
    const redactor = new SecretRedactor()
    redactor.register('abcd', 'ab', '', null, undefined, 0, 12345)
    expect([...redactor.registered].sort()).toEqual(['12345', 'abcd'])
    expect(redactor.redact('ab 12345')).toBe('ab ******')
  })

  it('can be cleared', () => {
    const redactor = new SecretRedactor()
    redactor.register('secret-value')
    redactor.clear()
    expect(redactor.registered).toEqual([])
    expect(redactor.redact('secret-value')).toBe('secret-value')
  })
})

describe('formatError (ported from test_logging_network.py)', () => {
  it('keeps the type when the message is empty', () => {
    class ConnectTimeout extends Error {}
    expect(formatError(new ConnectTimeout(''))).toBe('ConnectTimeout')
    expect(formatError(new TypeError('boom'))).toBe('TypeError: boom')
  })

  it('trims the message and handles non-error values', () => {
    class SteamClientError extends Error {}
    expect(formatError(new SteamClientError('  no key  '))).toBe('SteamClientError: no key')
    expect(formatError(new Error('plain'))).toBe('Error: plain')
    expect(formatError(null)).toBe('None')
  })
})

describe('loggers', () => {
  it('redacts the message and every argument before delegating', () => {
    const delegate = createCapturingLogger()
    const redactor = new SecretRedactor()
    redactor.register('steamy-key-123')
    const logger = createRedactingLogger(delegate.logger, redactor)

    logger.warn('request %s failed', 'https://api/x?key=steamy-key-123', 42)
    logger.error('Authorization: Bearer tok')
    logger.debug('user:pw@host')
    logger.info('Authorization: Bearer tok')

    expect(delegate.lines).toEqual([
      'warn | request %s failed | https://api/x?key=****** | 42',
      'error | Authorization: Bearer ******',
      'debug | user:pw@host',
      'info | Authorization: Bearer ******',
    ])
  })

  it('console logger joins arguments onto one line', () => {
    let written = ''
    const logger = createConsoleLogger({ write: (chunk: string) => (written += chunk) })
    logger.info('loaded', 'v1', 2)
    expect(written).toBe('[steam-status-monitor][info] loaded v1 2\n')
  })
})
