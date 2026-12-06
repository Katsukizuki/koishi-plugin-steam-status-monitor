/**
 * pyCompat.ts 里为价格 / 搜索移植新增的三个 Python 语义函数的黄金值验证：
 * pyRound（round 的 banker's rounding）、pyFloat（float() 的字面量规则）、pyCasefold（str.casefold()）。
 *
 * 黄金值由本机真实 Python 3.14 生成（与 tests/domain/pyCompat.golden.json 同一做法）：
 * round / float 为 try(repr(...)) 的结果，无法转换时记为 "ERR:<异常类型名>"；
 * casefold 为对全部码点与随机字符串逐字符比对的结果。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { pyCasefold, pyFloat, pyRound } from '../../src/domain/pyCompat.js'

/** 由真实 Python 3.14 生成（scripts/gen-py-compat-tables.py 的同批脚本，见仓库 docs）。 */
const golden = JSON.parse(
  readFileSync(new URL('./pyCompatAdditions.golden.json', import.meta.url), 'utf8'),
) as {
  round: [string, number, string][]
  float: [string, unknown, string][]
  casefold: [number, string][]
  casefoldStrings: [string, string][]
}

/** Python `repr(float)` 的 inf / nan 写法不能直接 Number()，单独还原。 */
function reprToNumber(text: string): number {
  if (text === 'inf') return Infinity
  if (text === '-inf') return -Infinity
  if (text === 'nan') return Number.NaN
  return Number(text)
}

const sameValue = (actual: number, expected: string): boolean => {
  const value = reprToNumber(expected)
  return actual === value || (Number.isNaN(actual) && Number.isNaN(value))
}

describe('pyRound (Python round)', () => {
  it('matches Python round(value, digits) on every golden case', () => {
    expect(golden.round.length).toBeGreaterThan(2000)
    const mismatches: string[] = []
    for (const [raw, digits, expected] of golden.round) {
      const value = reprToNumber(raw)
      let actual: number
      let thrown: RangeError | null = null
      try {
        actual = pyRound(value, digits)
      } catch (error) {
        thrown = error as RangeError
        actual = Number.NaN
      }
      if (expected.startsWith('ERR:')) {
        if (thrown === null) mismatches.push(`round(${raw}, ${digits}): expected ${expected}, got ${actual}`)
        continue
      }
      if (thrown !== null) {
        mismatches.push(`round(${raw}, ${digits}): unexpectedly threw ${thrown.message}`)
      } else if (!sameValue(actual, expected)) {
        mismatches.push(`round(${raw}, ${digits}): expected ${expected}, got ${actual}`)
      }
    }
    expect(mismatches).toEqual([])
  })

  it('rounds exact ties to even and keeps inf/nan through the float path', () => {
    expect([2.5, 3.5, -2.5, 0.5].map((value) => pyRound(value))).toEqual([2, 4, -2, 0])
    expect(pyRound(1.005, 2)).toBe(1)
    expect(pyRound(2.675, 2)).toBe(2.67)
    expect(pyRound(Infinity, 1)).toBe(Infinity)
    expect(pyRound(Number.NaN, 2)).toBeNaN()
  })

  it('the integer path (no digits) raises for inf/nan like Python', () => {
    expect(() => pyRound(Infinity)).toThrowError(/infinity/)
    expect(() => pyRound(Number.NaN)).toThrowError(/NaN/)
    expect(pyRound(96.74345531983024)).toBe(97)
  })
})

describe('pyFloat (Python float)', () => {
  it('matches Python float() on every golden case', () => {
    expect(golden.float.length).toBeGreaterThan(70)
    const mismatches: string[] = []
    for (const [kind, raw, expected] of golden.float) {
      const actual = pyFloat(raw)
      if (expected.startsWith('ERR:')) {
        if (actual !== null) mismatches.push(`float(${kind} ${String(raw)}): expected ${expected}, got ${actual}`)
        continue
      }
      if (!sameValue(actual ?? Number.NaN, expected)) {
        mismatches.push(`float(${kind} ${String(raw)}): expected ${expected}, got ${actual}`)
      }
    }
    expect(mismatches).toEqual([])
  })

  it('accepts the documented literal forms', () => {
    expect(pyFloat('1_000')).toBe(1000)
    expect(pyFloat('1e3')).toBe(1000)
    expect(pyFloat('1e1_0')).toBe(1e10)
    expect(pyFloat('１２')).toBe(12)
    expect(pyFloat('  .5 ')).toBe(0.5)
    expect(pyFloat('inf')).toBe(Infinity)
    expect(pyFloat('1e400')).toBe(Infinity)
    expect(pyFloat('abc')).toBeNull()
    expect(pyFloat('')).toBeNull()
  })
})

describe('pyCasefold (Python str.casefold)', () => {
  it('matches Python casefold on every code point whose folding differs', () => {
    expect(golden.casefold.length).toBeGreaterThan(1500)
    const mismatches: string[] = []
    for (const [codePoint, expected] of golden.casefold) {
      const actual = pyCasefold(String.fromCodePoint(codePoint))
      if (actual !== expected) mismatches.push(`U+${codePoint.toString(16)}: expected ${expected}, got ${actual}`)
    }
    expect(mismatches).toEqual([])
  })

  it('matches Python casefold on mixed sample strings', () => {
    expect(golden.casefoldStrings.length).toBeGreaterThan(500)
    const mismatches: string[] = []
    for (const [text, expected] of golden.casefoldStrings) {
      const actual = pyCasefold(text)
      if (actual !== expected) mismatches.push(`${JSON.stringify(text)}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
    }
    expect(mismatches).toEqual([])
  })

  it('folds the trademark and Sharp-s cases the game titles rely on', () => {
    expect(pyCasefold('ELDEN RING™')).toBe(pyCasefold('elden ring™'))
    expect(pyCasefold('ß')).toBe('ss')
    expect(pyCasefold('ſ')).toBe('s')
  })
})
