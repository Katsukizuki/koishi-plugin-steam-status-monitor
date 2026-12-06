/**
 * Python `html.unescape()` 的等价实现：把命名字符引用与数值字符引用还原成字符。
 *
 * ITAD 客户端解析 Steam 搜索页的 HTML 兜底结果（标题、缩略图地址）时用到。原插件直接调用标准库的
 * html.unescape，JS 没有内置的等价函数，而 npm 里的实现各有出入，所以按 CPython Lib/html/__init__.py
 * 的算法逐行移植：正则与替换规则照搬 Python 3.5–3.13 的 _charref / _replace_charref
 * （含不带分号的 legacy 实体、非法数值引用的纠错表），实体表见 htmlEntities.ts。
 */
import { HTML5_NAMED, INVALID_CHARREFS, INVALID_CODEPOINTS } from './htmlEntities.js'

/**
 * `&` 之后到分号为止的字符引用正文（捕获组 1），与 CPython `_charref` 逐字对应：
 * 先试十进制、再试十六进制数值引用，最后是 1–32 个“实体名字符”（不含空白、<、&、#、;）加可选分号。
 * 连续的 &（如 "&&amp;"）不需要特殊分支：第一处不匹配时正则引擎右移一格，与 re.sub 的行为一致。
 */
const CHARREF = /&(#[0-9]+;?|#[xX][0-9a-fA-F]+;?|[^\t\n\f <&#;]{1,32};?)/gu

function replaceCharRef(body: string): string {
  if (body[0] === '#') {
    // 数值引用
    const hex = body[1] === 'x' || body[1] === 'X'
    const digits = body.slice(hex ? 2 : 1).replace(/;+$/, '')
    const num = hex ? Number.parseInt(digits, 16) : Number.parseInt(digits, 10)
    if (Object.hasOwn(INVALID_CHARREFS, num)) return INVALID_CHARREFS[num]!
    if ((num >= 0xd800 && num <= 0xdfff) || num > 0x10ffff) return '\ufffd'
    if (INVALID_CODEPOINTS.includes(num)) return ''
    return String.fromCodePoint(num)
  }
  // 命名引用
  if (Object.hasOwn(HTML5_NAMED, body)) return HTML5_NAMED[body]!
  // 找最长的可匹配名称（标准如此规定）
  for (let length = body.length - 1; length > 1; length -= 1) {
    const name = body.slice(0, length)
    if (Object.hasOwn(HTML5_NAMED, name)) return HTML5_NAMED[name]! + body.slice(length)
  }
  return '&' + body
}

/** 把字符串里的命名与数值字符引用（如 &gt;、&#62;、&x3e;）还原成对应字符，规则同 HTML5 标准。 */
export function htmlUnescape(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(CHARREF, (_match, body: string) => replaceCharRef(body))
}
