/**
 * htmlUnescape（Python html.unescape 的移植）的黄金值验证与手工用例。
 * 黄金值由本机真实 Python 3.14 的 html.unescape 生成；疑难用例（不带分号的 legacy 实体、
 * CP1252 字节落点的纠错表、越界与代理项数值引用）全部保留，命名实体每 20 条抽 1 条、随机串每 10 条抽 1 条。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { htmlUnescape } from '../../../src/infrastructure/itad/html.js'

const golden = JSON.parse(readFileSync(new URL('./html.golden.json', import.meta.url), 'utf8')) as {
  html: [string, string][]
}

describe('htmlUnescape (Python html.unescape)', () => {
  it('matches Python html.unescape on every golden case', () => {
    expect(golden.html.length).toBeGreaterThan(400)
    const mismatches: string[] = []
    for (const [input, expected] of golden.html) {
      const actual = htmlUnescape(input)
      if (actual !== expected) mismatches.push(`${JSON.stringify(input)}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
    }
    expect(mismatches).toEqual([])
  })

  it('leaves plain text, lone ampersands and unknown names alone', () => {
    expect(htmlUnescape('ELDEN RING')).toBe('ELDEN RING')
    expect(htmlUnescape('')).toBe('')
    expect(htmlUnescape('a & b')).toBe('a & b')
    expect(htmlUnescape('&&')).toBe('&&')
    expect(htmlUnescape('&notit;')).toBe('¬it;') // 最长前缀匹配：&not 是已知实体
  })

  it('decodes the named and numeric trademark forms Steam uses', () => {
    expect(htmlUnescape('&trade;')).toBe('™')
    expect(htmlUnescape('&#8482;')).toBe('™')
    expect(htmlUnescape('&#x2122;')).toBe('™')
    expect(htmlUnescape('&amp;')).toBe('&')
    expect(htmlUnescape('&#65;')).toBe('A')
  })

  it('repairs cp1252 bytes, surrogates and out-of-range numbers like Python', () => {
    expect(htmlUnescape('&#153;')).toBe('™') // 0x99 → TRADE MARK SIGN
    expect(htmlUnescape('&#156;')).toBe('œ') // 0x9c → LATIN SMALL LIGATURE OE
    expect(htmlUnescape('&#0;')).toBe('\ufffd')
    expect(htmlUnescape('&#13;')).toBe('\r')
    expect(htmlUnescape('&#55296;')).toBe('\ufffd') // 0xD800
    expect(htmlUnescape('&#1114112;')).toBe('\ufffd') // 0x110000
    expect(htmlUnescape('&#65534;')).toBe('') // 0xFFFE 被丢弃
    expect(htmlUnescape('&#9;')).toBe('\t')
  })
})
