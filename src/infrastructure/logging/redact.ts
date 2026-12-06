/**
 * 日志脱敏：URL 查询里的密钥、Bearer 令牌、代理认证信息、运行时注册的密钥。
 *
 * Steam / ITAD / SteamGridDB 的 API Key 都放在 URL 查询串里，异常文案很容易把它们带进日志，
 * 因此所有日志出口都先经过这里。与原实现的差别：URL 里的认证信息改用正则匹配，
 * 嵌在较长文案中间的地址也能被清理（原实现只对整体是一个 URL 的文本生效）。
 */
import { pyStr, pyTruthy } from '../../domain/pyCompat.js'

// 相对原正则的加固：原写法 `api_?key` 只认下划线，会漏掉 `api-key=`；这里连字符与下划线都脱敏。
const SENSITIVE_QUERY = /([?&](?:key|api[-_]?key|apikey|token|access_token|secret|password)=)([^&#\s]+)/gi
const BEARER = /(authorization\s*[:=]\s*bearer\s+)(\S+)/gi
/** scheme:// 后面到第一个 / ? # 空白 之前、以 @ 结尾的那一段是认证信息。 */
const USERINFO = /([a-z][a-z0-9+.-]*:\/\/)([^/\s#@?]+)@/gi

const MASK = '******'

/** 清理一段文本里的敏感信息。`secrets` 为运行时注册的密钥。 */
export function redactSensitive(value: unknown, secrets: Iterable<string> = []): string {
  let text = pyStr(value)
  text = text.replace(SENSITIVE_QUERY, `$1${MASK}`)
  text = text.replace(BEARER, `$1${MASK}`)
  text = text.replace(USERINFO, `$1${MASK}:${MASK}@`)
  // 先替换更长的密钥，避免一个密钥是另一个的子串时留下残余
  const ordered = [...secrets].sort((a, b) => b.length - a.length)
  for (const secret of ordered) text = text.split(secret).join(MASK)
  return text
}

/**
 * 运行时密钥登记处。原实现用模块级全局集合；ChatLuna v2 的热重载要求可变状态归属于插件实例，
 * 因此改为由运行时创建并注入到日志与各客户端。
 */
export class SecretRedactor {
  private readonly secrets = new Set<string>()

  /** 登记运行时密钥，确保它们不会出现在之后的日志里（长度不足 4 的值不登记，避免误伤短字符串）。 */
  register(...values: unknown[]): void {
    for (const value of values) {
      if (!pyTruthy(value)) continue
      const text = pyStr(value)
      if (text.length >= 4) this.secrets.add(text)
    }
  }

  redact(value: unknown): string {
    return redactSensitive(value, this.secrets)
  }

  get registered(): readonly string[] {
    return [...this.secrets]
  }

  clear(): void {
    this.secrets.clear()
  }
}

/** 把异常格式化成可读文本。超时类异常的 message 经常为空，此时只保留类型名。 */
export function formatError(error: unknown): string {
  if (error instanceof Error) {
    const constructorName = error.constructor?.name
    const name = constructorName && constructorName !== 'Error' ? constructorName : (error.name || 'Error')
    const text = (error.message ?? '').trim()
    return text ? `${name}: ${text}` : name
  }
  if (error === null || error === undefined) return pyStr(error)
  return pyStr(error)
}
