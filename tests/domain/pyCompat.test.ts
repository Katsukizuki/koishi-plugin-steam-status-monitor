import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  pyFixed,
  pyInt,
  pyIsAsciiDigit,
  pyIsDigit,
  pyStr,
  pyStrOrEmpty,
  pyToAsciiDigits,
  pyTruthy,
} from '../../src/domain/pyCompat.js'

/** 由真实 Python 3.14 生成（scripts/gen-py-compat-golden.py）。 */
const golden = JSON.parse(readFileSync(new URL('./pyCompat.golden.json', import.meta.url), 'utf8')) as {
  fixed: { v: string; d: number; s: string }[]
  int: { t: 'none' | 'bool' | 'int' | 'float' | 'str'; v?: unknown; out: number | null }[]
  isdigit: { v: string; isdigit: boolean; ascii: boolean }[]
}

const toJsValue = (kind: string, value: unknown): unknown => {
  switch (kind) {
    case 'none':
      return null
    case 'bool':
    case 'int':
    case 'float':
    case 'str':
      return value
    default:
      throw new Error(`unknown kind ${kind}`)
  }
}

describe('pyFixed', () => {
  it('matches Python format(value, ".Nf") on every golden case', () => {
    expect(golden.fixed.length).toBeGreaterThan(3000)
    const mismatches: string[] = []
    for (const item of golden.fixed) {
      const actual = pyFixed(Number(item.v), item.d)
      if (actual !== item.s) mismatches.push(`${item.v} .${item.d}f: expected ${item.s}, got ${actual}`)
    }
    expect(mismatches).toEqual([])
  })

  it('rounds exact ties to even, unlike Number.prototype.toFixed', () => {
    // 这些正是 toFixed 会做错的情形：它在精确的二分之一处一律进位。
    expect([1.25, 2.25, 0.125, 0.375].map((value) => value.toFixed(1))).toEqual(['1.3', '2.3', '0.1', '0.4'])
    expect([1.25, 2.25, 0.125, 0.375].map((value) => pyFixed(value, 1))).toEqual(['1.2', '2.2', '0.1', '0.4'])
  })

  it('handles non-finite input and negative zero like Python', () => {
    expect(pyFixed(NaN, 2)).toBe('nan')
    expect(pyFixed(Infinity, 2)).toBe('inf')
    expect(pyFixed(-Infinity, 2)).toBe('-inf')
    expect(pyFixed(-0, 1)).toBe('-0.0')
    expect(pyFixed(-0.04, 1)).toBe('-0.0')
  })

  it('pads with zeros and rejects an invalid digit count', () => {
    expect(pyFixed(12.5, 2)).toBe('12.50')
    expect(pyFixed(0, 3)).toBe('0.000')
    expect(pyFixed(1.5, 0)).toBe('2')
    expect(() => pyFixed(1.5, -1)).toThrow(RangeError)
    expect(() => pyFixed(1.5, 1.5)).toThrow(RangeError)
  })
})

describe('pyInt', () => {
  it('matches Python int() on every golden case', () => {
    const mismatches: string[] = []
    for (const item of golden.int) {
      const actual = pyInt(toJsValue(item.t, item.v))
      if (actual !== item.out) {
        mismatches.push(`${item.t} ${JSON.stringify(item.v)}: expected ${item.out}, got ${actual}`)
      }
    }
    expect(golden.int.length).toBeGreaterThan(20)
    expect(mismatches).toEqual([])
  })

  it('returns null for containers, which Python rejects with TypeError', () => {
    expect(pyInt([])).toBeNull()
    expect(pyInt({})).toBeNull()
    expect(pyInt(undefined)).toBeNull()
  })
})

describe('pyIsDigit / pyIsAsciiDigit', () => {
  it('matches Python for ASCII digit checks', () => {
    for (const item of golden.isdigit) {
      expect(pyIsAsciiDigit(item.v), JSON.stringify(item.v)).toBe(item.ascii)
    }
  })

  it('matches Python for decimal digits, and treats non-decimal "digits" as non-digits', () => {
    for (const item of golden.isdigit) {
      const pythonIntAccepts = pyInt(item.v) !== null
      const expected = pythonIntAccepts ? item.isdigit : false
      // 上标、带圈等字符在 Python 里 isdigit() 为 True，但 int() 同样报错；本实现一律按非数字处理。
      expect(pyIsDigit(item.v), JSON.stringify(item.v)).toBe(expected)
    }
  })
})

describe('pyToAsciiDigits', () => {
  it('folds fullwidth and other decimal-digit blocks to ASCII', () => {
    expect(pyToAsciiDigits('１２３')).toBe('123')
    expect(pyToAsciiDigits('٠١٢٣')).toBe('0123')
    expect(pyToAsciiDigits('१२३ abc 7')).toBe('123 abc 7')
  })
})

describe('pyTruthy', () => {
  it('follows Python truthiness for scalars', () => {
    expect(pyTruthy(null)).toBe(false)
    expect(pyTruthy(undefined)).toBe(false)
    expect(pyTruthy(false)).toBe(false)
    expect(pyTruthy(0)).toBe(false)
    expect(pyTruthy('')).toBe(false)
    expect(pyTruthy(NaN)).toBe(true)
    expect(pyTruthy('0')).toBe(true)
    expect(pyTruthy([])).toBe(false)
    expect(pyTruthy([0])).toBe(true)
    expect(pyTruthy({})).toBe(false)
    expect(pyTruthy({ a: 0 })).toBe(true)
    expect(pyTruthy(new Map())).toBe(false)
    expect(pyTruthy(new Map([['a', 0]]))).toBe(true)
    expect(pyTruthy(new Set())).toBe(false)
    expect(pyTruthy(new Set([0]))).toBe(true)
    expect(pyTruthy(new Date(0))).toBe(true)
  })
})

describe('pyStr / pyStrOrEmpty', () => {
  it('renders None, booleans and numbers the Python way', () => {
    expect(pyStr(null)).toBe('None')
    expect(pyStr(undefined)).toBe('None')
    expect(pyStr(true)).toBe('True')
    expect(pyStr(false)).toBe('False')
    expect(pyStr(NaN)).toBe('nan')
    expect(pyStr(Infinity)).toBe('inf')
    expect(pyStr(730)).toBe('730')
  })

  it('turns every falsy value into an empty string, including 0', () => {
    expect(pyStrOrEmpty(0)).toBe('')
    expect(pyStrOrEmpty('')).toBe('')
    expect(pyStrOrEmpty(null)).toBe('')
    expect(pyStrOrEmpty(false)).toBe('')
    expect(pyStrOrEmpty('730')).toBe('730')
    expect(pyStrOrEmpty(730)).toBe('730')
  })
})
