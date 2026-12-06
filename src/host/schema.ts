/**
 * 插件配置的 Schema（宿主层）。
 *
 * 由 src/config.ts 的 CONFIG_FIELDS 机械生成，键集合与默认值只有那一份定义。
 * 本文件是 src/ 中仅有的两个 import '@chatluna/schema' 的位置之一（另一处是 AI 工具的参数定义）。
 */
import { Schema } from '@chatluna/schema'
import { CONFIG_FIELDS, DEFAULT_CONFIG } from '../config.js'
import type { Config as ConfigType, ConfigKey } from '../config.js'

function buildField(key: ConfigKey): Schema<any> {
  const meta = CONFIG_FIELDS[key]
  let field: Schema<any>
  switch (meta.kind) {
    case 'number': {
      // 配置里的数值全部是非负整数（间隔、人数、小时数、等级），与原 Schema 的 int 类型一致。
      field = Schema.natural()
      if (meta.min !== undefined) field = field.min(meta.min)
      if (meta.max !== undefined) field = field.max(meta.max)
      break
    }
    case 'boolean':
      field = Schema.boolean()
      break
    case 'enum':
      field = Schema.union(meta.options ?? [])
      break
    case 'secret':
      field = Schema.string().role('secret')
      break
    default:
      field = Schema.string()
  }
  const description = meta.hint ? `${meta.description}：${meta.hint}` : meta.description
  return field.description(description).default(DEFAULT_CONFIG[key])
}

export function buildConfigSchema(): Schema<ConfigType> {
  const dict = {} as Record<ConfigKey, Schema<any>>
  for (const key of Object.keys(CONFIG_FIELDS) as ConfigKey[]) {
    dict[key] = buildField(key)
  }
  return Schema.object(dict) as Schema<ConfigType>
}

export const Config = buildConfigSchema()
