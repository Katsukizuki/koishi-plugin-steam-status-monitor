/**
 * 请求地址的拼装：对应 httpx 的 `params=` 序列化。
 *
 * httpx 只保留非保留字符（A-Za-z0-9-._~）与文本里已有的 %XX，其余一律百分号编码，
 * 空格是 %20 而不是 +；JS 的 URLSearchParams 与 encodeURIComponent 都不完全一样，所以单独实现。
 */
import { pyStr } from '../../domain/pyCompat.js'

export type QueryParamValue = string | number | boolean
export type QueryParams = Readonly<Record<string, QueryParamValue>>

function percentEncode(text: string): string {
  // 捕获组让 split 把已有的 %XX 原样留在结果里（奇数下标）。
  return text
    .split(/(%[A-Fa-f0-9]{2})/)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : encodeURIComponent(part).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`),
    )
    .join('')
}

/** 参数值转成字符串；布尔按 httpx 的写法是 "true" / "false"。 */
function paramText(value: QueryParamValue): string {
  if (value === true) return 'true'
  if (value === false) return 'false'
  return pyStr(value)
}

/** 把 params 追加到 url 的查询串（保持键的先后顺序）；params 为空时原样返回 url。 */
export function withQuery(url: string, params: QueryParams): string {
  const pairs = Object.entries(params)
  if (pairs.length === 0) return url
  const query = pairs.map(([key, value]) => `${percentEncode(key)}=${percentEncode(paramText(value))}`).join('&')
  return `${url}${url.includes('?') ? '&' : '?'}${query}`
}
