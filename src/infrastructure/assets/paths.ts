/**
 * 静态资源路径（对应原插件 src/shared/paths.py）。
 *
 * 原插件用 `Path(__file__).resolve().parents[2]` 定位包根：源码文件位于 <包根>/src/shared/。
 * 这里编译产物在 <包根>/lib/infrastructure/assets/、源码在 <包根>/src/infrastructure/assets/，
 * 两者都是向上三级，因此按同一个规则推算，源码态（vitest）与发布态（lib/）结果一致。
 *
 * 只移植资产相关的常量：CONFIG_PATH（配置改由数据库保存）与 PAGES_DIR（Web 后台不移植）没有对应物。
 * 本模块顶层只有不可变常量，不含可变状态。
 */
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

/** 插件包根目录（对应 PROJECT_ROOT）。 */
export const PROJECT_ROOT = resolve(MODULE_DIR, '..', '..', '..')
/** assets/ 目录（对应 ASSETS_DIR）。 */
export const ASSETS_DIR = join(PROJECT_ROOT, 'assets')
/** 安装包自带的字体目录（对应 FONTS_DIR）；安装包不含字体文件，这里只有 manifest.json。 */
export const FONTS_DIR = join(ASSETS_DIR, 'fonts')
/** 字体包清单（对应 FONT_MANIFEST_PATH）。 */
export const FONT_MANIFEST_PATH = join(FONTS_DIR, 'manifest.json')
/** 内置图片目录（对应 IMAGES_DIR），含 missingcover.jpg、unknown_avatar.jpg 等。 */
export const IMAGES_DIR = join(ASSETS_DIR, 'images')
/** 天赋（superpower）文案表（对应 ABILITIES_PATH）。 */
export const ABILITIES_PATH = join(ASSETS_DIR, 'abilities.txt')

/** 字体包必须包含的 5 个字体文件（对应 REQUIRED_FONT_FILES），顺序即状态卡“已就绪文件”的统计顺序。 */
export const REQUIRED_FONT_FILES = [
  'NotoSansHans-Regular.otf',
  'NotoSansHans-Medium.otf',
  'MiSans-Regular.ttf',
  'MiSans-Bold.ttf',
  'MiSans-Light.ttf',
] as const

export type RequiredFontFile = (typeof REQUIRED_FONT_FILES)[number]

/** assets 目录下的文件路径（对应 asset_path(*parts)）。 */
export function assetPath(...parts: string[]): string {
  return join(ASSETS_DIR, ...parts)
}
