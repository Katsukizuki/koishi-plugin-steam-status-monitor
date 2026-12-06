import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { pyFloatRepr, pyRepr, pyStringRepr, pyTypeName } from '../../src/domain/pyRepr.js'

/** 由真实 Python 3.14 生成（scripts/gen-py-repr-golden.py）。 */
const golden = JSON.parse(readFileSync(new URL('./pyRepr.golden.json', import.meta.url), 'utf8')) as {
  float: { kind: string; v: string; repr: string; name: string }[]
  other: { kind: string; v: unknown; repr: string; name: string }[]
}

describe('pyRepr against Python golden values', () => {
  it('matches Python repr(float) on every golden case', () => {
    expect(golden.float.length).toBeGreaterThan(30)
    for (const item of golden.float) {
      const value = Number(item.v)
      // 两边的文本都必须能无损还原成同一个 double，否则逐字比较没有意义
      expect(Number(item.repr)).toBe(value)
      expect(pyFloatRepr(value), `${item.v}`).toBe(item.repr)
    }
  })

  it('matches Python repr(v) and type(v).__name__ on every golden case', () => {
    expect(golden.other.length).toBeGreaterThan(40)
    for (const item of golden.other) {
      expect(pyRepr(item.v), JSON.stringify(item.v)).toBe(item.repr)
      expect(pyTypeName(item.v), JSON.stringify(item.v)).toBe(item.name)
    }
  })
})

describe('pyFloatRepr special values', () => {
  it('renders nan and infinities the Python way', () => {
    expect(pyFloatRepr(Number.NaN)).toBe('nan')
    expect(pyFloatRepr(Number.POSITIVE_INFINITY)).toBe('inf')
    expect(pyFloatRepr(Number.NEGATIVE_INFINITY)).toBe('-inf')
    expect(pyFloatRepr(-0)).toBe('-0.0')
  })
})

describe('pyTypeName beyond JSON values', () => {
  it('names bigint as int and falls back to the JS type name', () => {
    expect(pyTypeName(76561197960265728n)).toBe('int')
    expect(pyTypeName(undefined)).toBe('NoneType')
    expect(pyTypeName((() => {}) as unknown)).toBe('function')
  })
})

describe('pyStringRepr quoting', () => {
  it('prefers single quotes and switches only when the text has a single quote and no double quote', () => {
    expect(pyStringRepr('abc')).toBe("'abc'")
    expect(pyStringRepr('it\'s')).toBe('"it\'s"')
    expect(pyStringRepr('say "hi"')).toBe('\'say "hi"\'')
    expect(pyStringRepr('both \' and "')).toBe('\'both \\\' and "\'')
  })

  it('escapes control characters, non-breaking spaces and line separators', () => {
    expect(pyStringRepr('a\u00e9\u4e2d')).toBe("'aé中'")
    expect(pyStringRepr('\u2028')).toBe("'\\u2028'")
    expect(pyStringRepr('\ud800')).toBe("'\\ud800'")
    expect(pyStringRepr('\u{1f600}')).toBe("'😀'")
  })
})

describe('pyRepr containers', () => {
  it('renders nested lists and objects with the separators Python uses', () => {
    expect(pyRepr([1, ['a', null], {}])).toBe("[1, ['a', None], {}]")
    expect(pyRepr({ a: 1, b: [true, 'x'] })).toBe("{'a': 1, 'b': [True, 'x']}")
    // 键按对象自身的顺序输出（整数键的重排在 JSON.parse 阶段就已发生）
    const ordered = { b: 1, a: 2 }
    expect(pyRepr(ordered)).toBe("{'b': 1, 'a': 2}")
  })

  it('does not recurse forever on cyclic structures', () => {
    const list: unknown[] = [1]
    list.push(list)
    expect(pyRepr(list)).toBe('[1, [...]]')
    const record: Record<string, unknown> = { self: null }
    record.self = record
    expect(pyRepr(record)).toBe("{'self': {...}}")
  })

  it('prints integer-valued numbers the way Python prints ints', () => {
    // 1e16 在 JS 里是整数值的 number，按 int 输出；Python 的 repr(1e16) 是 '1e+16'，
    // 这正是 pyRepr 说明里的已知差异（pyFloatRepr 本身仍按 Python 规则，见黄金值用例）。
    expect(pyRepr(570)).toBe('570')
    expect(pyRepr(570.5)).toBe('570.5')
    expect(pyRepr(1e16)).toBe('10000000000000000')
    expect(pyRepr(-0)).toBe('-0.0')
  })
})
