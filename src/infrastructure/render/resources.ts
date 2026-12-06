/**
 * 渲染所需的宿主资源：字体簿、字体路径、素材目录与日志器。
 * 由插件运行时创建并传给各卡片渲染器；卡片本身不读取全局环境。
 */
import type { Logger } from '../logging/logger.js'
import type { FontBook } from './canvas.js'

export interface RenderResources {
  fonts: FontBook
  regularFontPath: string | null
  boldFontPath: string | null
  dataDir: string
  imagesDir: string
  logger: Logger
  /** 可选的远程图片下载器（由宿主接入 HttpClient）；未提供时远程封面降级为占位。 */
  imageDownloader?: (url: string) => Promise<import('./canvas.js').Surface | null>
}

/** 无字体时至少让 canvas 用自己的默认 sans-serif（中文可能缺字形，但流程不能断）。 */
export function fallbackFont(sizePx: number, bold: boolean): string {
  return `${bold ? 700 : 400} ${sizePx}px sans-serif`
}
