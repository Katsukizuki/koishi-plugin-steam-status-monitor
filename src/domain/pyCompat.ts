/**
 * Python 语义的等价实现，仅供从原插件逐行移植的代码使用。
 *
 * 原插件用 Python 写成，不少边界行为依赖其隐含语义：真值判断、`int()` 的解析规则、
 * `str or ""` 对 0 的处理、`.1f` 的“四舍六入五成双”舍入。这些在 JS 里都有细微差异，
 * 正常输入下不可见，在边界值上却会造成可观察的偏差，因此集中实现并由 tests/domain/pyCompat.test.ts
 * 对照真实 Python 的输出逐位验证。
 */
import { PY_CASEFOLD_EXCEPTIONS } from './pyCompatData.js'

/** Python `bool(v)`：None、false、0、空串、空容器为假，其余为真（NaN 为真）。 */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'bigint') return value !== 0n
  if (Array.isArray(value)) return value.length > 0
  if (value instanceof Map || value instanceof Set) return value.size > 0
  if (typeof value === 'object') {
    // 普通对象对应 Python dict（空 dict 为假）；Date 等无“长度”概念的实例仍为真。
    if (value instanceof Date) return true
    return Object.keys(value).length > 0
  }
  return true
}

/** Python `str(v)`。浮点数按 JS 的最短往返表示输出（原代码只对整数做 str()）。 */
export function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'nan'
    if (value === Infinity) return 'inf'
    if (value === -Infinity) return '-inf'
  }
  return String(value)
}

/** Python `str(v or "")`：v 为假值时得到空串（注意数字 0 也会变成空串）。 */
export function pyStrOrEmpty(value: unknown): string {
  return pyTruthy(value) ? pyStr(value) : ''
}

/** 各 Unicode 十进制数字区块（Nd）的“0”码点，用于把非 ASCII 数字折算成数值。 */
const DECIMAL_ZEROES = [
  0x0030, 0x0660, 0x06f0, 0x07c0, 0x0966, 0x09e6, 0x0a66, 0x0ae6, 0x0b66, 0x0be6, 0x0c66, 0x0ce6, 0x0d66,
  0x0de6, 0x0e50, 0x0ed0, 0x0f20, 0x1040, 0x1090, 0x17e0, 0x1810, 0x1946, 0x19d0, 0x1a80, 0x1a90, 0x1b50,
  0x1bb0, 0x1c40, 0x1c50, 0xa620, 0xa8d0, 0xa900, 0xa9d0, 0xa9f0, 0xaa50, 0xabf0, 0xff10,
]

const DECIMAL_DIGIT = /^\p{Nd}$/u

/**
 * Python `str.isdigit()`：全部字符都是 Unicode 十进制数字（含全角、阿拉伯-印度数字等）时为真，空串为假。
 * 不包含上标、带圈等“Digit”类字符：Python 对它们返回 True，但随后 `int()` 同样报错。
 */
export function pyIsDigit(text: string): boolean {
  if (!text) return false
  for (const char of text) {
    if (!DECIMAL_DIGIT.test(char)) return false
  }
  return true
}

/** Python `text.isascii() and text.isdigit()`。 */
export function pyIsAsciiDigit(text: string): boolean {
  return /^[0-9]+$/.test(text)
}

/** 把文本里的 Unicode 十进制数字折算成对应的 ASCII 数字，其余字符原样保留。 */
export function pyToAsciiDigits(text: string): string {
  let out = ''
  for (const char of text) {
    if (DECIMAL_DIGIT.test(char)) {
      const code = char.codePointAt(0)!
      let zero = 0x30
      for (const candidate of DECIMAL_ZEROES) {
        if (code >= candidate && code < candidate + 10) {
          zero = candidate
          break
        }
      }
      out += String.fromCharCode(0x30 + (code - zero))
    } else {
      out += char
    }
  }
  return out
}

/**
 * Python `int(v)`：数值向零截断；字符串须为十进制整数的字面量写法
 * （可带首尾空白与正负号，数字之间允许单个下划线，如 "1_000"）；
 * 无法解析时返回 null（对应 TypeError / ValueError）。`int("3.5")` 在 Python 里同样报错。
 */
export function pyInt(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'bigint') return Number(value)
  if (typeof value !== 'string') return null
  const text = pyToAsciiDigits(value.trim())
  if (!/^[+-]?\d(?:_?\d)*$/.test(text)) return null
  return Number(text.replace(/_/g, ''))
}

const FLOAT_VIEW = new DataView(new ArrayBuffer(8))

/** 把有限正的 double 精确分解为 mantissa × 2^exponent（mantissa 为整数）。 */
function decomposeFloat(value: number): { mantissa: bigint; exponent: number } {
  FLOAT_VIEW.setFloat64(0, value)
  const hi = FLOAT_VIEW.getUint32(0)
  const lo = FLOAT_VIEW.getUint32(4)
  const expBits = (hi >>> 20) & 0x7ff
  const fraction = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo)
  if (expBits === 0) return { mantissa: fraction, exponent: -1074 }
  return { mantissa: fraction | (1n << 52n), exponent: expBits - 1075 }
}

/**
 * Python `format(value, ".{digits}f")`。
 *
 * 按 double 的精确十进制展开做“四舍六入五成双”舍入，与 `Number.prototype.toFixed` 有两处不同：
 * toFixed 在精确的二分之一处一律进位，且其舍入依赖浮点乘法的中间误差。
 * 例：1.25 保留 1 位，Python 得 "1.2"，toFixed 得 "1.3"。
 */
export function pyFixed(value: number, digits: number): string {
  if (!Number.isFinite(value)) {
    if (Number.isNaN(value)) return 'nan'
    return value > 0 ? 'inf' : '-inf'
  }
  if (!Number.isInteger(digits) || digits < 0 || digits > 100) {
    throw new RangeError('digits must be an integer between 0 and 100')
  }
  const negative = value < 0 || Object.is(value, -0)
  const { mantissa, exponent } = decomposeFloat(Math.abs(value))
  // |value| × 10^digits = mantissa × 2^exponent × 10^digits
  let numerator: bigint
  let denominator = 1n
  if (exponent >= 0) {
    numerator = mantissa << BigInt(exponent)
  } else {
    // mantissa / 2^k = mantissa × 5^k / 10^k
    const k = BigInt(-exponent)
    numerator = mantissa * 5n ** k
    denominator = 10n ** k
  }
  numerator *= 10n ** BigInt(digits)
  let rounded = numerator / denominator
  const remainder = numerator % denominator
  if (remainder !== 0n) {
    const twice = remainder * 2n
    if (twice > denominator || (twice === denominator && rounded % 2n === 1n)) rounded += 1n
  }
  const text = rounded.toString().padStart(digits + 1, '0')
  const body = digits === 0 ? text : `${text.slice(0, -digits)}.${text.slice(-digits)}`
  return negative ? `-${body}` : body
}

/**
 * Python `round(value, digits)`。
 *
 * Python 先按 double 的精确十进制展开做“四舍六入五成双”舍入，再转回最接近的 double；
 * 这里用 pyFixed 得到同一个十进制串再转回数字，所以逐位一致。
 * `Math.round` 有两处不同：恰在二分之一处一律远离零，且依赖浮点乘法的中间误差。
 * 例：round(2.5) 得 2、round(3.5) 得 4，round(1.005, 2) 得 1。
 *
 * 与 Python 一致地分成两条路径：省略 digits（`__round__(None)`）时返回整数，
 * 对 inf / NaN 抛错；显式传 digits（哪怕是 0）时走浮点路径，inf / NaN 原样返回。
 * 已知差异：digits 为负或非整数时 Python 另有行为，本移植未用到，一律按 pyFixed 的约束抛错。
 */
export function pyRound(value: number, digits?: number): number {
  if (digits === undefined) {
    if (Number.isNaN(value)) throw new RangeError('cannot convert float NaN to integer')
    if (!Number.isFinite(value)) throw new RangeError('cannot convert float infinity to integer')
    return Number(pyFixed(value, 0))
  }
  if (!Number.isFinite(value)) return value
  return Number(pyFixed(value, digits))
}

/** Python `float()` 的数字字面量：整数 / 小数（小数点后可以没有数字）/ 指数，数字之间允许单个下划线（PEP 515）。 */
const FLOAT_NUMBER =
  /^[+-]?(?:(?:\d(?:_?\d)*)(?:\.(?:\d(?:_?\d)*)?)?|\.(?:\d(?:_?\d)*))(?:[eE][+-]?(?:\d(?:_?\d)*))?$/
const FLOAT_SPECIAL = /^([+-]?)(nan|inf(?:inity)?)$/i

/** Python `str.strip()` 认定的空白（JS 的 trim() 会多剥 \ufeff、漏掉 \x1c-\x1f，不能直接用）。 */
const FLOAT_STRIP_EDGES =
  /^[ \t\n\r\f\v\x1c-\x1f\x85\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[ \t\n\r\f\v\x1c-\x1f\x85\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/gu

/**
 * Python `float(v)`：数值、布尔与数字字符串转成浮点数，无法转换时返回 null（对应 TypeError / ValueError）。
 *
 * 字符串允许首尾 Python 空白、`inf` / `infinity` / `nan`（不分大小写）、指数记法与数字间的单个下划线；
 * 非 ASCII 的十进制数字先折算成 ASCII（`float("１２")` 得 12）。空串、`"abc"`、`"0x10"` 都是 ValueError。
 */
export function pyFloat(value: unknown): number | null {
  if (typeof value === 'number') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'bigint') return Number(value)
  if (typeof value !== 'string') return null
  const text = pyToAsciiDigits(value).replace(FLOAT_STRIP_EDGES, '')
  const special = FLOAT_SPECIAL.exec(text)
  if (special) return special[2]!.toLowerCase() === 'nan' ? NaN : special[1] === '-' ? -Infinity : Infinity
  return FLOAT_NUMBER.test(text) ? Number(text.replace(/_/g, '')) : null
}

/**
 * Python `str.casefold()`。
 *
 * 与 `toLowerCase()` 只在一张小例外表上不同（ß→ss、连字拆开、带下标 iota 的希腊字母、切罗基字母等）。
 * 做法是先整体小写（保留 JS 对词尾 Σ 的上下文判断），再逐字符查表；表的键集合由真实 Python
 * 对全部码点逐一比对得出（见 pyCompatData.ts）。
 */
export function pyCasefold(text: string): string {
  const lowered = text.toLowerCase()
  let out = ''
  for (const char of lowered) {
    out += Object.hasOwn(PY_CASEFOLD_EXCEPTIONS, char) ? PY_CASEFOLD_EXCEPTIONS[char]! : char
  }
  return out
}
