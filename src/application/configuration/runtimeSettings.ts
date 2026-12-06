/**
 * 运行时配置解析、`/steam set` 热更新与 `/steam config` 脱敏输出。
 *
 * 对应原插件 src/plugin/runtime_config.py 的 parse_smart_poll_intervals / apply_hot_update，
 * 以及 presentation/commands/ops.py 的 config。所有方法均无宿主依赖，持久化由
 * SettingsOverrideService 注入；密钥字段在配置输出中始终隐藏。
 */
import {
  CONFIG_FIELDS,
  DEFAULT_CONFIG,
  SECRET_KEYS,
  isHotSettableKey,
  resolveConfig,
  toSnakeCase,
} from '../../config.js'
import type { Config, ConfigKey, HotSettableKey } from '../../config.js'
import { pyStr } from '../../domain/pyCompat.js'
import type { SettingsOverrideService } from './settingsOverride.js'

const TRUE_WORDS = new Set(['1', 'true', 'on', 'yes', '开启', '启用'])
const FALSE_WORDS = new Set(['0', 'false', 'off', 'no', '关闭', '禁用'])

export interface HotUpdateResult {
  ok: boolean
  message: string
  key?: HotSettableKey
  value?: unknown
}

export interface RuntimeSettingsDeps {
  base: () => Config
  overrides: SettingsOverrideService
}

/** 解析逗号分隔的智能轮询间隔；非法输入返回 null。 */
export function parseSmartPollIntervals(value: unknown): number[] | null {
  const source = typeof value === 'string'
    ? value.split(',').map((item) => item.trim()).filter(Boolean)
    : Array.isArray(value) ? value : null
  if (!source) return null
  const result: number[] = []
  for (const item of source) {
    if (typeof item === 'number') {
      if (!Number.isSafeInteger(item)) return null
      result.push(item)
      continue
    }
    const text = pyStr(item).trim()
    if (!/^[+-]?\d+$/.test(text)) return null
    const parsed = Number(text)
    if (!Number.isSafeInteger(parsed)) return null
    result.push(parsed)
  }
  return result
}

function canonicalKey(input: string): HotSettableKey | null {
  const text = input.trim()
  for (const key of Object.keys(CONFIG_FIELDS) as ConfigKey[]) {
    if (key === text || toSnakeCase(key) === text) return isHotSettableKey(key) ? key : null
  }
  return null
}

function parseBoolean(value: string): boolean | null {
  const text = value.trim().toLowerCase()
  if (TRUE_WORDS.has(text)) return true
  if (FALSE_WORDS.has(text)) return false
  return null
}

function parseHotValue(key: HotSettableKey, raw: string): { ok: true; value: unknown } | { ok: false; message: string } {
  const meta = CONFIG_FIELDS[key]
  if (meta.kind === 'boolean') {
    const value = parseBoolean(raw)
    return value === null ? { ok: false, message: '类型错误，应为 true/false' } : { ok: true, value }
  }
  if (meta.kind === 'number') {
    const text = raw.trim()
    if (!/^[+-]?\d+$/.test(text)) return { ok: false, message: '类型错误，应为整数' }
    const value = Number(text)
    if (!Number.isSafeInteger(value)) return { ok: false, message: '类型错误，应为整数' }
    if (meta.min !== undefined && value < meta.min) return { ok: false, message: `取值不能小于 ${meta.min}` }
    if (meta.max !== undefined && value > meta.max) return { ok: false, message: `取值不能大于 ${meta.max}` }
    return { ok: true, value }
  }
  if (meta.kind === 'enum') {
    const text = raw.trim()
    const options = meta.options ?? []
    const matched = options.find((option) => option.toLowerCase() === text.toLowerCase())
    return matched === undefined
      ? { ok: false, message: `类型错误，应为 ${options.join(' / ')}` }
      : { ok: true, value: matched }
  }

  if (key === 'smartPollIntervals') {
    const intervals = parseSmartPollIntervals(raw)
    return intervals === null
      ? { ok: false, message: '类型错误，应为逗号分隔的整数' }
      : { ok: true, value: intervals.join(',') }
  }
  return { ok: true, value: raw.trim() }
}

function displayValue(value: unknown): string {
  return typeof value === 'boolean' ? (value ? 'true' : 'false') : pyStr(value ?? '')
}

export class RuntimeSettingsService {
  private readonly deps: RuntimeSettingsDeps

  constructor(deps: RuntimeSettingsDeps) {
    this.deps = deps
  }

  /** 基础配置 + 数据库覆盖层；每次返回新对象，调用方不会改到默认配置。 */
  settings(): Config {
    const overrides = Object.fromEntries(this.deps.overrides.entries())
    return resolveConfig({ ...this.deps.base(), ...overrides })
  }

  /** `/steam set`：接受 camelCase 或原 AstrBot snake_case 键名。 */
  async applyHotUpdate(inputKey: string, rawValue: string): Promise<HotUpdateResult> {
    const key = canonicalKey(inputKey)
    if (!key) return { ok: false, message: `无效参数: ${inputKey}` }
    const parsed = parseHotValue(key, rawValue)
    if (!parsed.ok) return { ok: false, message: parsed.message, key }
    await this.deps.overrides.set(key, parsed.value)
    return {
      ok: true,
      key,
      value: parsed.value,
      message: `已设置 ${toSnakeCase(key)} = ${displayValue(parsed.value)}`,
    }
  }

  /** `/steam config`：输出有效配置，所有密钥统一脱敏。 */
  formatConfig(): string {
    const settings = this.settings()
    const lines = Object.keys(DEFAULT_CONFIG).map((rawKey) => {
      const key = rawKey as ConfigKey
      const value = (SECRET_KEYS as readonly ConfigKey[]).includes(key)
        ? '****** (已隐藏)'
        : displayValue(settings[key])
      return `${toSnakeCase(key)}: ${value}`
    })
    const intervals = parseSmartPollIntervals(settings.smartPollIntervals) ?? []
    lines.push(`智能轮询间隔（分钟）: ${intervals.join(',')}（依次为[游戏中, 12分钟内, 12分钟~3小时, 3小时~24小时, 24~48小时, 超过48小时]）`)
    return `当前配置：\n${lines.join('\n')}`
  }
}
