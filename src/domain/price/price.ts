/**
 * 价格查询的纯工具：汇率折算、商店区回退与锁区判断、查询词与商店链接的解析。
 *
 * 对应原插件的 src/shared/utils/price.py。金额按“外币 → CNY → 目标币种”两步折算。
 *
 * summaryToCurrency 按约定的键名（current_price、steam_low_currency…）改写摘要，这些键是 ITAD 客户端、
 * Steam 商店客户端、应用层与渲染卡片之间的数据契约，因此保持原插件里的写法（snake_case）不做转换。
 */
import { pyFloat, pyRound, pyStr, pyStrOrEmpty, pyTruthy } from '../pyCompat.js'

export type Rates = Readonly<Record<string, number>>

/**
 * 汇率表：open.er-api.com 与 frankfurter.app 双源交叉核验值（差异 <0.4%，UTC 2026-09-10 更新），
 * 表示 1 单位外币折合多少 CNY。金额按“外币 → CNY → 目标币种”两步折算。
 */
export const RATES: Rates = Object.freeze({
  CNY: 1.0, // 人民币
  USD: 6.7254, // 美元
  EUR: 7.8167, // 欧元
  JPY: 0.0438, // 日元
  KRW: 0.005, // 韩元
  RUB: 0.078, // 俄罗斯卢布
  UAH: 0.1506, // 乌克兰格里夫纳
  TRY: 0.1392, // 土耳其里拉
  GBP: 9.1017, // 英镑
  PLN: 1.8211, // 波兰兹罗提
  BRL: 1.3186, // 巴西雷亚尔
  INR: 0.0708, // 印度卢比
  HKD: 0.8576, // 港元
  TWD: 0.2142, // 新台币（按 USD 交叉估算）
})

/** 主货币 → ITAD / Steam 查询区：主货币决定查询哪个国家 / 地区的商店价。 */
export const CURRENCY_REGION: Readonly<Record<string, string>> = Object.freeze({
  CNY: 'CN',
  JPY: 'JP',
  USD: 'US',
  EUR: 'DE',
  GBP: 'GB',
  KRW: 'KR',
  RUB: 'RU',
  UAH: 'UA',
  TRY: 'TR',
  PLN: 'PL',
  BRL: 'BR',
  INR: 'IN',
  HKD: 'HK',
  TWD: 'TW',
})

/** 国区锁区时的商店回退顺序：港、台、日、美。 */
export const STORE_REGION_FALLBACKS: readonly string[] = Object.freeze(['HK', 'TW', 'JP', 'US'])

/** 主区优先，其后追加未锁区回退，去重且保持顺序。 */
export function storeRegionCandidates(preferred: unknown = 'CN'): string[] {
  const first = pyStr(pyTruthy(preferred) ? preferred : 'CN').trim().toUpperCase() || 'CN'
  const ordered: string[] = []
  for (const code of [first, ...STORE_REGION_FALLBACKS]) {
    if (code && !ordered.includes(code)) ordered.push(code)
  }
  return ordered
}

/** 主区无商店价、且实际命中了其它区时，视为锁区。`regionPrices` 以区代码为键。 */
export function isStoreRegionLocked(preferred: unknown, actualRegion: unknown = null, regionPrices: unknown = null): boolean {
  const wanted = pyStrOrEmpty(preferred).trim().toUpperCase()
  if (!wanted) return false
  const actual = pyStrOrEmpty(actualRegion).trim().toUpperCase()
  const available = new Set(Object.keys((pyTruthy(regionPrices) ? regionPrices : {}) as object).map((code) => pyStr(code).toUpperCase()))
  if (available.has(wanted)) return false
  if (actual && actual !== wanted) return true
  return [...available].some((code) => code !== wanted)
}

/** Python `re.escape()`：正则元字符前加反斜杠（原实现只会传入 "price"、"px" 这类普通词）。 */
function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
}

/** 从完整消息中剥掉 /steam price（或 px）前缀，保留含空格的游戏名。 */
export function extractPriceQuery(rawMsg: unknown, prefix: string): string {
  const pattern = new RegExp(`^[/.。／]*\\s*(?:steam\\s+)?${escapeRegExp(prefix)}\\s*`, 'i')
  return pyStrOrEmpty(rawMsg)
    .trim()
    .replace(pattern, '')
    .trim()
}

/**
 * 从 Steam 商店链接提取 appid（如 https://store.steampowered.com/app/412020/_/ → 412020）；非链接返回 null。
 * `\d` 按 Python 的 str 语义取全部 Unicode 十进制数字（全角数字也认）。
 */
export function extractSteamAppid(text: unknown): string | null {
  const match = /(?:store\.)?steampowered\.com\/app\/([\p{Nd}]+)/u.exec(pyStrOrEmpty(text))
  return match ? match[1]! : null
}

/** 将金额从 fromCurrency 折算到 toCurrency；任一币种无汇率或金额非数值时原样返回。 */
export function convert(price: unknown, fromCurrency: unknown, toCurrency: unknown, rates: Rates | null = null): unknown {
  if (price === null || price === undefined || !pyTruthy(fromCurrency) || !pyTruthy(toCurrency)) return price
  const table = pyTruthy(rates) ? (rates as Rates) : RATES
  const from = pyStr(fromCurrency).toUpperCase()
  const to = pyStr(toCurrency).toUpperCase()
  if (from === to) return price
  const amount = pyFloat(price)
  if (amount === null) return price
  const fromRate = Object.hasOwn(table, from) ? table[from] : undefined
  const toRate = Object.hasOwn(table, to) ? table[to] : undefined
  if (!fromRate || !toRate) return price
  return pyRound((amount * fromRate) / toRate, 2)
}

/** (金额字段, 币种字段) 的对应关系，顺序与原实现一致；逐个依次处理，前一步改写的币种会被后一步读到。 */
const SUMMARY_FIELDS: readonly (readonly [string, string])[] = Object.freeze([
  ['current_price', 'currency'],
  ['current_regular', 'currency'],
  ['steam_low', 'steam_low_currency'],
  ['history_low', 'history_low_currency'],
  ['lowest', 'history_low_currency'],
  ['cdk_amount', 'cdk_currency'],
])

/**
 * 将价格摘要金额统一折算为目标币种，返回新对象，不修改入参。
 *
 * 顶层当前价使用 currency；Steam 史低、历史最低价和第三方价格分别使用自己的来源币种字段，
 * 避免跨来源金额被错误解释或重复换算。
 */
export function summaryToCurrency(
  summary: Record<string, unknown> | null | undefined,
  target: unknown = 'CNY',
  rates: Rates | null = null,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(pyTruthy(summary) ? summary : {}) }
  const to = pyStr(pyTruthy(target) ? target : 'CNY').toUpperCase()
  const table = pyTruthy(rates) ? (rates as Rates) : RATES
  for (const [field, currencyField] of SUMMARY_FIELDS) {
    const amount = out[field]
    const source = pyStrOrEmpty(out[currencyField]).toUpperCase()
    if (amount === null || amount === undefined || !source || source === to) continue
    if (!Object.hasOwn(table, source) || !Object.hasOwn(table, to)) continue
    out[field] = convert(amount, source, to, table)
    out[currencyField] = to
  }
  if (pyTruthy(out.currency)) out.currency = pyStr(out.currency).toUpperCase()
  return out
}
