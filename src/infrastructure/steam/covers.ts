/**
 * 排行卡用的游戏胶囊封面本地缓存。
 *
 * 对应原插件 src/infrastructure/clients/steam.py 的 get_game_cover_url：从商店 appdetails 取 header_image，
 * 换成小图地址后下载到 <数据目录>/covers/<appid>.jpg，30 天刷新一次；全部下载失败时回退到本地的旧图。
 *
 * 与原实现的差别：
 * - 写文件改为“先写临时文件再改名”，避免渲染时读到半截文件（原实现直接覆盖写）；
 * - 文件名只接受纯数字 appid（原实现直接拼接，未做校验）；
 * - 原实现里读取 `_game_cover_cache` 的分支从未生效（这个属性在代码里没有赋值过），不移植。
 */
import { existsSync } from 'node:fs'
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isAbortError } from '../../application/ports/clock.js'
import type { Clock } from '../../application/ports/clock.js'
import { pyIsAsciiDigit, pyStr, pyTruthy } from '../../domain/pyCompat.js'
import { pyGet } from '../../domain/pyObject.js'
import { pyRepr } from '../../domain/pyRepr.js'
import type { HttpTransport } from '../http/client.js'
import type { Logger } from '../logging/logger.js'
import { DEFAULT_STEAM_STORE_BASE, normalizeBaseUrl } from './client.js'

/** 本地封面的刷新周期：30 天。 */
const REFRESH_INTERVAL_SECONDS = 30 * 24 * 3600
/** 找不到封面时依次尝试的语言区域。 */
const COVER_LANGUAGES = ['schinese', 'japanese', 'en'] as const
const TIMEOUT_MS = 10_000

export interface SteamCoverCacheOptions {
  /** 插件数据目录；封面写在它的 covers/ 子目录里。 */
  dataDir: string
  transport: HttpTransport
  clock: Clock
  logger: Logger
  /** 商店根地址，默认官方。 */
  storeBaseUrl?: string
}

export class SteamCoverCache {
  private readonly coverDir: string
  private readonly transport: HttpTransport
  private readonly clock: Clock
  private readonly logger: Logger
  private readonly storeBaseUrl: string
  private tempCounter = 0

  constructor(options: SteamCoverCacheOptions) {
    this.coverDir = join(options.dataDir, 'covers')
    this.transport = options.transport
    this.clock = options.clock
    this.logger = options.logger
    this.storeBaseUrl = normalizeBaseUrl(options.storeBaseUrl, DEFAULT_STEAM_STORE_BASE)
  }

  /** 封面目录（“清除缓存”指令会整目录删除）。 */
  get directory(): string {
    return this.coverDir
  }

  /**
   * 获取游戏封面图本地路径，自动缓存到本地并定期刷新。
   * forceUpdate 为 true 时强制重新下载覆盖本地。
   */
  async getGameCoverUrl(gameid: unknown, forceUpdate = false, signal?: AbortSignal): Promise<string | null> {
    if (!pyTruthy(gameid)) return null
    const gid = pyStr(gameid)
    if (!pyIsAsciiDigit(gid)) return null
    await mkdir(this.coverDir, { recursive: true })
    const coverPath = join(this.coverDir, `${gid}.jpg`)
    // 本地已有且未过期的封面直接复用；其余情况（不存在、已过期、forceUpdate）都重新下载。
    if (!forceUpdate && existsSync(coverPath)) {
      const lastMtime = (await stat(coverPath)).mtimeMs / 1000
      if (this.clock.nowSeconds() - lastMtime <= REFRESH_INTERVAL_SECONDS) return coverPath
    }
    const tempPath = `${coverPath}.${process.pid}.${this.tempCounter++}.tmp`
    try {
      for (const lang of COVER_LANGUAGES) {
        const url = `${this.storeBaseUrl}/api/appdetails?${new URLSearchParams({ appids: gid, l: lang })}`
        const response = await this.transport.request<string>(
          { url, timeoutMs: TIMEOUT_MS, responseType: 'text' },
          signal,
        )
        if (response.status !== 200) {
          this.logger.warn(`获取游戏封面API失败: HTTP ${response.status} (gameid=${gid}, lang=${lang})`)
          continue
        }
        const data: unknown = JSON.parse(response.data)
        const info = pyGet(pyGet(data, gid, {}), 'data', {})
        const headerImage = pyGet(info, 'header_image')
        if (!pyTruthy(headerImage)) {
          this.logger.info(
            `未找到游戏封面字段 header_image (gameid=${gid}, lang=${lang})，API返回data: ${pyRepr(info).slice(0, 200)}`,
          )
          continue
        }
        const smallImage = pyStr(headerImage).replace('_header.jpg', '_capsule_184x69.jpg')
        const image = await this.transport.request<Buffer>(
          { url: smallImage, timeoutMs: TIMEOUT_MS, responseType: 'buffer' },
          signal,
        )
        if (image.status === 200) {
          await writeFile(tempPath, image.data)
          await rename(tempPath, coverPath)
          return coverPath
        }
        this.logger.warn(`封面图片下载失败: HTTP ${image.status} url=${smallImage} (gameid=${gid}, lang=${lang})`)
      }
    } catch (error) {
      await rm(tempPath, { force: true })
      if (signal?.aborted || isAbortError(error)) throw error
      this.logger.warn(`获取/缓存游戏封面异常: ${error instanceof Error ? error.message : pyStr(error)} (gameid=${gid})`)
    }
    // 如果下载失败且本地有旧图，兜底返回旧图
    return existsSync(coverPath) ? coverPath : null
  }
}
