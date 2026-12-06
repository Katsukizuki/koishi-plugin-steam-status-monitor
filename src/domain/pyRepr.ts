/**
 * Python `repr()` 与 `type(v).__name__` 的等价实现。
 *
 * 原插件在日志里用 f-string 直接嵌入响应片段，例如
 * `Steam 返回异常响应（类型={type(resp_data).__name__}，值={resp_data}）`。这些文本只进日志、不面向用户，
 * 但排障时要能和原插件的日志对上，所以按 Python 的规则输出，而不是 JS 的 `[object Object]`。
 *
 * 只处理 JSON 形态的值（null / boolean / number / string / array / object）。行为由
 * tests/domain/pyRepr.golden.json（真实 Python 生成）逐条验证。
 */

/** Python `type(v).__name__`。整数样式的 number 记为 int，其余记为 float。 */
export function pyTypeName(value: unknown): string {
  if (value === null || value === undefined) return 'NoneType'
  if (typeof value === 'boolean') return 'bool'
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float'
  if (typeof value === 'bigint') return 'int'
  if (typeof value === 'string') return 'str'
  if (Array.isArray(value)) return 'list'
  if (typeof value === 'object') return 'dict'
  return typeof value
}

/** Python `repr(float)`：最短往返数字位不变，定点 / 指数记法的切换点与指数位数按 Python 的规则。 */
export function pyFloatRepr(value: number): string {
  if (Number.isNaN(value)) return 'nan'
  if (value === Infinity) return 'inf'
  if (value === -Infinity) return '-inf'
  if (Object.is(value, -0)) return '-0.0'

  // JS 的最短往返表示；去掉记法差异后数字位与 Python 相同。
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/i.exec(String(value))
  if (!match) return String(value)
  const sign = match[1]
  const whole = match[2]
  const fraction = match[3] ?? ''
  const exponent = match[4] ? Number(match[4]) : 0
  let digits = `${whole}${fraction}`
  // 以 0.d1d2… × 10^decpt 表示：整数部分有几位，小数点就落在第几位之后。
  let decpt = whole.length + exponent
  const leading = digits.length - digits.replace(/^0+/, '').length
  digits = digits.slice(leading)
  decpt -= leading
  if (digits === '') {
    digits = '0'
    decpt = 1
  }
  // JS 到 1e21 才切到指数记法，所以 '10000000000000000' 这种写法带着成串的尾零；Python 的最短数字位不含它们。
  const trailing = digits.length - digits.replace(/0+$/, '').length
  digits = digits.slice(0, digits.length - trailing)

  if (decpt <= -4 || decpt > 16) {
    const mantissa = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits
    const power = decpt - 1
    const digitsOfPower = Math.abs(power).toString().padStart(2, '0')
    return `${sign}${mantissa}e${power < 0 ? '-' : '+'}${digitsOfPower}`
  }
  if (decpt <= 0) return `${sign}0.${'0'.repeat(-decpt)}${digits}`
  if (decpt >= digits.length) return `${sign}${digits}${'0'.repeat(decpt - digits.length)}.0`
  return `${sign}${digits.slice(0, decpt)}.${digits.slice(decpt)}`
}

/** Python 判定为“不可打印”的码点：控制、格式、代理项、私用、未分配、行/段分隔符，以及空格以外的分隔符。 */
const NON_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]|\p{Zs}(?!\u0020)/u

function escapeChar(char: string): string | null {
  switch (char) {
    case '\\':
      return '\\\\'
    case '\n':
      return '\\n'
    case '\r':
      return '\\r'
    case '\t':
      return '\\t'
    default:
      break
  }
  const code = char.codePointAt(0)!
  if (code < 0x20 || (code >= 0x7f && NON_PRINTABLE.test(char))) {
    if (code <= 0xff) return `\\x${code.toString(16).padStart(2, '0')}`
    if (code <= 0xffff) return `\\u${code.toString(16).padStart(4, '0')}`
    return `\\U${code.toString(16).padStart(8, '0')}`
  }
  return null
}

/** Python `repr(str)`：默认单引号；只在含单引号且不含双引号时改用双引号。 */
export function pyStringRepr(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'"
  let out = ''
  for (const char of text) {
    const escaped = escapeChar(char)
    if (escaped !== null) out += escaped
    else if (char === quote) out += `\\${char}`
    else out += char
  }
  return `${quote}${out}${quote}`
}

/**
 * Python `repr(v)`，适用于 JSON 形态的值。
 * 已知差异：JSON 里的 `570.0` 解析后无法与 `570` 区分，会按 int 输出 `570` 而不是 `570.0`。
 */
export function pyRepr(value: unknown, seen: Set<unknown> = new Set()): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  // -0 只可能来自浮点数（Python 的 int 没有 -0），按 float 输出 '-0.0'。
  if (typeof value === 'number') return Number.isInteger(value) && !Object.is(value, -0) ? String(value) : pyFloatRepr(value)
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'string') return pyStringRepr(value)
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[...]'
    seen.add(value)
    const body = value.map((item) => pyRepr(item, seen)).join(', ')
    seen.delete(value)
    return `[${body}]`
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return '{...}'
    seen.add(value)
    const entries = Object.entries(value).map(([key, item]) => `${pyStringRepr(key)}: ${pyRepr(item, seen)}`)
    seen.delete(value)
    return `{${entries.join(', ')}}`
  }
  return String(value)
}
