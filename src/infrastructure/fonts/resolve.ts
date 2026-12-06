/**
 * 字体路径解析：内置目录 → 数据目录 → 系统字体 → “没有字体”（对应原插件 src/shared/fonts.py）。
 *
 * 与原实现的差别：
 * - 原实现把解析缓存、已记录的缺失字体、数据目录等放在模块级全局
 *   （_path_cache / _logged_missing / _data_fonts_dir / _bundled_dir），热重载后互相串扰；
 *   这里全部收进 FontResolver 实例：运行时创建一个实例，注入给字体包服务（configure / invalidate）
 *   与各渲染器。
 * - load_truetype 在这里只负责“挑出字体文件路径”（loadTruetype），字号原样带回，不依赖 @napi-rs/canvas；
 *   向画布库注册字体由渲染层完成。原实现里“文件存在但 PIL 打不开就换下一个候选”的行为，
 *   通过可选的 canLoad 探测回调保留：探测返回 false 视同加载失败，继续尝试下一个候选。
 *
 * 与原 Python 名字的对应：configure_font_resolver → configure，resolve_font_path → resolveFontPath，
 * bundled_fonts_complete → bundledFontsComplete，_system_font_candidates → systemFontCandidates。
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { FONTS_DIR, REQUIRED_FONT_FILES } from '../assets/paths.js'
import { silentLogger, type Logger } from '../logging/logger.js'

/** 字体包之外的兜底字体：Windows / macOS 微软雅黑、苹方等系统字体的候选顺序与原实现一致。 */
const WINDOWS_FONT_DIR = 'C:\\Windows'

/** 未指定字体名时使用的常规字体（对应 resolve_font_path 里的默认值）。 */
export const DEFAULT_FONT_NAME = 'NotoSansHans-Regular.otf'
/** bold = true 时使用的字重（对应 resolve_font_path 的 bold 分支）。 */
export const BOLD_FONT_NAME = 'NotoSansHans-Medium.otf'

/** 字体的来源：入参本身是文件路径 / 按文件名解析到 / 系统字体 / 一个都没有。 */
export type FontSource = 'file' | 'named' | 'system' | 'default'

/** loadTruetype 的结果。path 为 null 表示没有任何可用字体文件（对应 PIL 的 ImageFont.load_default()）。 */
export interface FontChoice {
  readonly path: string | null
  /** 调用方请求的字号，原样带回。 */
  readonly size: number
  readonly source: FontSource
  /** 实际用来解析的文件名（bold 时已替换为 Medium）。 */
  readonly name: string
}

export interface FontResolverOptions {
  /** 日志器；找不到字体时输出 error。 */
  logger?: Logger
  /** 平台，默认 process.platform。只影响系统字体候选与 Windows 的大小写不敏感扫描，测试可覆盖。 */
  platform?: NodeJS.Platform
  /** Windows 目录，默认取环境变量 WINDIR，再回落 C:\Windows。 */
  windir?: string
  /** 内置字体目录，默认 assets/fonts。 */
  bundledDir?: string | null
}

/** 对应 _existing_file：路径非空且是文件时原样返回，否则 null。 */
function existingFile(path: string | null | undefined): string | null {
  return path && existsSync(path) && statSync(path).isFile() ? path : null
}

export class FontResolver {
  private readonly logger: Logger
  private readonly platform: NodeJS.Platform
  private readonly windir: string
  private dataFontsDir = ''
  private bundledDir: string
  /** 解析结果缓存（含“没找到”的负结果），键为 `${name}|${int(bold)}`。 */
  private readonly pathCache = new Map<string, string | null>()
  /** 已经打过“找不到”日志的字体名与 `${name}|default`，保证每种只报一次。 */
  private readonly loggedMissing = new Set<string>()

  constructor(options: FontResolverOptions = {}) {
    this.logger = options.logger ?? silentLogger
    this.platform = options.platform ?? process.platform
    this.windir = options.windir ?? process.env.WINDIR ?? WINDOWS_FONT_DIR
    this.bundledDir = options.bundledDir || FONTS_DIR
  }

  /** 注入数据目录与内置字体目录并清空缓存（对应 configure_font_resolver）。 */
  configure(dataDir: string | null | undefined, bundledDir?: string | null): void {
    this.dataFontsDir = dataDir ? join(dataDir, 'fonts') : ''
    if (bundledDir) this.bundledDir = bundledDir
    this.invalidate()
  }

  /** 字体包安装、清理后调用：清空解析缓存与“已记录缺失”（对应 invalidate）。 */
  invalidate(): void {
    this.pathCache.clear()
    this.loggedMissing.clear()
  }

  /** 内置目录里 5 个必需字体是否齐全（对应 bundled_fonts_complete）。 */
  bundledFontsComplete(bundledDir?: string | null): boolean {
    const root = bundledDir || this.bundledDir
    return (REQUIRED_FONT_FILES as readonly string[]).every((name) => existingFile(join(root, name)) !== null)
  }

  /**
   * 系统字体候选（对应 _system_font_candidates）。名字里带 bold / medium 或 bold = true 时优先粗体文件。
   * 原实现在 Linux 列表里为“不需要粗体”留了一个空串占位，这里直接省略（空串永远不是文件，结果相同）。
   */
  systemFontCandidates(name: string, bold = false): string[] {
    const lower = name.toLowerCase()
    const wantBold = bold || lower.includes('bold') || lower.includes('medium')
    if (this.platform === 'win32') {
      const fonts = join(this.windir, 'Fonts')
      return [join(fonts, wantBold ? 'msyhbd.ttc' : 'msyh.ttc'), join(fonts, 'msyh.ttc')]
    }
    if (this.platform === 'darwin') {
      return [
        '/System/Library/Fonts/PingFang.ttc',
        '/System/Library/Fonts/STHeiti Light.ttc',
        '/Library/Fonts/Arial Unicode.ttf',
      ]
    }
    return [
      '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
      ...(wantBold ? ['/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc'] : []),
      '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
      '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
      '/usr/share/fonts/truetype/noto/NotoSansSC-Regular.otf',
      '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc',
    ]
  }

  /**
   * 返回可用字体路径；找不到时返回 null，不抛异常（对应 resolve_font_path）。
   * 顺序：内置目录 → 数据目录 →（Windows）数据目录里仅大小写不同的同名文件 → 系统字体。
   */
  resolveFontPath(name: string, options: { bold?: boolean } = {}): string | null {
    let fontName = name
    if (!fontName) fontName = DEFAULT_FONT_NAME
    if (options.bold) fontName = BOLD_FONT_NAME
    const cacheKey = `${fontName}|${options.bold ? 1 : 0}`
    const cached = this.pathCache.get(cacheKey)
    if (cached !== undefined) return cached

    const candidates: string[] = [join(this.bundledDir, fontName)]
    if (this.dataFontsDir) candidates.push(join(this.dataFontsDir, fontName))
    if (this.platform === 'win32') {
      // Windows 大小写不敏感：数据目录里可能是手动拷贝的不同大小写
      if (this.dataFontsDir && existsSync(this.dataFontsDir) && statSync(this.dataFontsDir).isDirectory()) {
        try {
          const expected = fontName.toLowerCase()
          for (const entry of readdirSync(this.dataFontsDir)) {
            if (entry.toLowerCase() === expected) candidates.push(join(this.dataFontsDir, entry))
          }
        } catch {
          // 对应原实现的 except OSError: pass
        }
      }
    }

    let found: string | null = null
    for (const path of candidates) {
      found = existingFile(path)
      if (found) break
    }
    if (!found) {
      if (!this.loggedMissing.has(fontName)) {
        this.loggedMissing.add(fontName)
        this.logger.error(`[Font] 找不到字体文件 ${fontName}，卡片可能出现方块字`)
      }
      for (const path of this.systemFontCandidates(fontName, options.bold)) {
        found = existingFile(path)
        if (found) break
      }
    }
    this.pathCache.set(cacheKey, found)
    return found
  }

  /**
   * 对应 load_truetype：依次尝试 name、fallbacks 里的文件名（本身是文件路径时直接使用），
   * 再尝试系统字体；全部落空时返回 path = null（原实现回退 PIL 默认字体并只报一次 error）。
   *
   * @param canLoad 可选探测：返回 false 视同加载失败，继续下一个候选（对应 PIL 的 try/except）。
   */
  loadTruetype(
    name: string,
    size: number,
    fallbacks: readonly (string | null | undefined)[] = [],
    canLoad?: (path: string) => boolean,
  ): FontChoice {
    for (const fontName of [name, ...fallbacks]) {
      if (!fontName) continue
      const givenFile = existingFile(fontName)
      const path = givenFile ?? this.resolveFontPath(fontName)
      if (!path) continue
      if (canLoad && !canLoad(path)) continue
      return { path, size, source: givenFile ? 'file' : 'named', name: fontName }
    }
    for (const path of this.systemFontCandidates(name)) {
      if (!existingFile(path)) continue
      if (canLoad && !canLoad(path)) continue
      return { path, size, source: 'system', name }
    }
    const fallbackKey = `${name}|default`
    if (!this.loggedMissing.has(fallbackKey)) {
      this.loggedMissing.add(fallbackKey)
      this.logger.error(`[Font] 字体 ${name} 加载失败，已回退默认字体，卡片可能出现方块字`)
    }
    return { path: null, size, source: 'default', name }
  }
}
