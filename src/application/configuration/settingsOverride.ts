/**
 * `/steam set` 的持久化配置覆盖层。
 *
 * 对应原插件 runtime_config.py 写回 plugin.config 的行为；本移植把覆盖值与宿主基础配置
 * 分开保存。存储端口只要求整表读写，可适配现有 MonitorStore.saveSettings 或测试替身。
 */

export interface SettingsOverrideStore {
  load(): Promise<ReadonlyMap<string, unknown>>
  save(settings: ReadonlyMap<string, unknown>): Promise<void>
}

export class SettingsOverrideService {
  private readonly store: SettingsOverrideStore
  private readonly values = new Map<string, unknown>()
  private queue: Promise<void> = Promise.resolve()

  constructor(store: SettingsOverrideStore) {
    this.store = store
  }

  async load(): Promise<void> {
    const loaded = await this.store.load()
    this.values.clear()
    for (const [key, value] of loaded) this.values.set(key, value)
  }

  get(key: string): unknown {
    return this.values.get(key)
  }

  has(key: string): boolean {
    return this.values.has(key)
  }

  entries(): readonly (readonly [string, unknown])[] {
    return [...this.values]
  }

  async set(key: string, value: unknown): Promise<void> {
    const write = this.queue.then(async () => {
      const next = new Map(this.values)
      next.set(key, value)
      await this.store.save(next)
      this.values.clear()
      for (const [entryKey, entryValue] of next) this.values.set(entryKey, entryValue)
    })
    this.queue = write.catch(() => {})
    return write
  }

  async whenIdle(): Promise<void> {
    await this.queue
  }
}
