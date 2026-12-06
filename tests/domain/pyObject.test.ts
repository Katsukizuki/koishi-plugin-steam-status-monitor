import { describe, expect, it } from 'vitest'
import { isRecord, pyGet, pyIntValue, pyIsInt } from '../../src/domain/pyObject.js'

describe('isRecord', () => {
  it('accepts plain objects only', () => {
    expect(isRecord({})).toBe(true)
    expect(isRecord({ a: 1 })).toBe(true)
    expect(isRecord(null)).toBe(false)
    expect(isRecord(undefined)).toBe(false)
    expect(isRecord([])).toBe(false)
    expect(isRecord('dict')).toBe(false)
    expect(isRecord(3)).toBe(false)
  })
})

describe('pyGet', () => {
  it('behaves like dict.get with a default for missing keys and keeps explicit null', () => {
    const record = { present: 'value', nothing: null, zero: 0, no: false }
    expect(pyGet(record, 'present')).toBe('value')
    expect(pyGet(record, 'missing')).toBeUndefined()
    expect(pyGet(record, 'missing', 'fallback')).toBe('fallback')
    expect(pyGet(record, 'nothing', 'fallback')).toBeNull()
    expect(pyGet(record, 'zero', 'fallback')).toBe(0)
    expect(pyGet(record, 'no', 'fallback')).toBe(false)
  })

  it('raises like AttributeError when the target is not a dict', () => {
    for (const [target, name] of [
      [null, 'NoneType'],
      [['a'], 'list'],
      ['text', 'str'],
      [5, 'int'],
      [1.5, 'float'],
      [true, 'bool'],
    ] as const) {
      expect(() => pyGet(target, 'key')).toThrow(`'${name}' object has no attribute 'get'`)
    }
  })
})

describe('pyIsInt / pyIntValue', () => {
  it('treats bools as ints the way isinstance(v, int) does', () => {
    expect(pyIsInt(1)).toBe(true)
    expect(pyIsInt(-76561198)).toBe(true)
    expect(pyIsInt(true)).toBe(true)
    expect(pyIsInt(false)).toBe(true)
    expect(pyIsInt(1.5)).toBe(false)
    expect(pyIsInt(Number.NaN)).toBe(false)
    expect(pyIsInt(Number.POSITIVE_INFINITY)).toBe(false)
    expect(pyIsInt('1')).toBe(false)
    expect(pyIsInt(null)).toBe(false)
    expect(pyIsInt({})).toBe(false)

    expect(pyIntValue(true)).toBe(1)
    expect(pyIntValue(false)).toBe(0)
    expect(pyIntValue(42)).toBe(42)
  })
})
