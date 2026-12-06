/**
 * Python 对“字典”的隐含语义：`in`、`.get(key, default)`、`isinstance(v, int)`。
 *
 * 原插件直接对接口反序列化出的 dict 调用 `.get()`；当上游返回的形态不对（None、list、字符串）时，
 * Python 抛 AttributeError / TypeError / KeyError，被外层的 `except Exception` 接住后走重试或降级分支。
 * JS 里对非对象取属性只会得到 undefined，不会打断流程，结果会悄悄走错分支，所以这里把“抛错”显式还原出来。
 */
import { pyTypeName } from './pyRepr.js'

/** 值是否为“字典形态”：非 null、非数组的对象。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Python `obj.get(key, default)`；obj 不是字典时抛错，对应 AttributeError。 */
export function pyGet(obj: unknown, key: string, fallback?: unknown): unknown {
  if (!isRecord(obj)) {
    throw new Error(`'${pyTypeName(obj)}' object has no attribute 'get'`)
  }
  return key in obj ? obj[key] : fallback
}

/**
 * Python `isinstance(v, int)` 在 JSON 值域内的等价：bool 是 int 的子类，所以 True 也算 int。
 * 已知差异：JSON 里的 `570.0` 解析后与 `570` 无法区分，会被当成 int（Python 里它是 float，不算）。
 */
export function pyIsInt(value: unknown): value is number | boolean {
  return typeof value === 'boolean' || (typeof value === 'number' && Number.isInteger(value))
}

/** Python `int` 在参与比较时的数值：True 为 1，False 为 0。 */
export function pyIntValue(value: number | boolean): number {
  return typeof value === 'boolean' ? (value ? 1 : 0) : value
}
