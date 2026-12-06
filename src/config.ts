/**
 * 插件配置（框架无关）。
 *
 * 本文件是配置的唯一数据源：接口类型、默认值、字段元信息都定义在这里。
 * 宿主层的 Schema（host/schema.ts）由 CONFIG_FIELDS 机械生成，因此两处的键集合与默认值不会漂移。
 *
 * 键名由原 AstrBot 配置（snake_case）转为 camelCase，默认值与原 `_conf_schema.json` 一致。
 * 原 QQ 官方机器人 / 指令面板相关的 10 个键不再提供（由平台适配器负责）。
 */

export type PriceCurrency =
  | 'CNY' | 'JPY' | 'USD' | 'EUR' | 'GBP' | 'KRW' | 'RUB' | 'UAH'
  | 'TRY' | 'PLN' | 'BRL' | 'INR' | 'HKD' | 'TWD'

export type PriceRegion = 'CN' | 'US' | 'JP' | 'KR' | 'RU' | 'UA' | 'TR' | 'HK' | 'TW'

export type PriceCompareRegion = 'NONE' | PriceRegion

/** 过滤模式的取值沿用原插件的中文串：它同时是用户在配置和 `/steam BL` 里输入的字面量。 */
export type GameFilterMode = '全部游戏' | '白名单' | '黑名单'

export type OwnedGamesNotifyStyle = 'auto' | 'detailed' | 'compact'

export interface Config {
  // ---- 凭据与接口地址 ----
  steamApiKey: string
  sgdbApiKey: string
  itadApiKey: string
  itadApiBase: string
  steamApiBase: string
  steamStoreBase: string
  sgdbApiBase: string

  // ---- 价格查询 ----
  priceCurrency: PriceCurrency
  priceRegion: PriceRegion
  priceCompareRegions: PriceCompareRegion

  // ---- 轮询 ----
  fixedPollInterval: number
  smartPollIntervals: string
  retryTimes: number
  maxGroupSize: number
  detailedPollLog: boolean

  // ---- 功能开关 ----
  enableAchievementPoll: boolean
  enableSteamStyle: boolean
  enableGameStartNotify: boolean
  enableGameEndNotify: boolean
  enableNetworkFluctuationNotify: boolean
  enableUserOnlineNotify: boolean
  enableUserOfflineNotify: boolean

  // ---- 通知 ----
  notifySendImage: boolean
  notifySendText: boolean
  notifyQuietHours: string

  // ---- 网络 ----
  enableProxy: boolean
  proxyUrl: string
  sslCaFile: string

  // ---- 字体包 ----
  fontDownloadEnabled: boolean
  fontPackUrl: string
  fontDownloadTimeoutSec: number

  // ---- 媒体缓存 ----
  cacheAvatarHours: number
  cacheAvatarFrameHours: number
  cacheCoverVerticalHours: number
  cacheCoverHorizontalHours: number

  // ---- 游戏过滤 ----
  gameFilterMode: GameFilterMode
  gameFilterIds: string

  // ---- 排行榜 ----
  rankPushHour: number
  rankPushMinute: number

  // ---- 游戏库新入库 ----
  enableOwnedGamesNotify: boolean
  ownedGamesPollInterval: number
  ownedGamesIncludeFree: boolean
  ownedGamesMaxPerNotify: number
  ownedGamesDailyBudget: number
  ownedGamesIgnoreAppids: string
  ownedGamesGraceDays: number
  ownedGamesNotifyStyle: OwnedGamesNotifyStyle
  ownedGamesAutoCompactThreshold: number
  ownedGamesCompactPageSize: number
  ownedGamesCompactMaxPages: number
  ownedGamesCompactCoverConcurrency: number

  // ---- 指令权限（本移植新增） ----
  adminAuthority: number
  memberAuthority: number
}

export type ConfigKey = keyof Config

/** 字段的构造器类型。约束保证声明的 kind 与 Config 里的 TS 类型一致。 */
export type ConfigKindFor<T> = T extends boolean
  ? 'boolean'
  : T extends number
    ? 'number'
    : string extends T
      ? 'string' | 'secret'
      : T extends string
        ? 'enum' | 'string' | 'secret'
        : never

export interface ConfigFieldMeta<T> {
  kind: ConfigKindFor<T>
  description: string
  hint?: string
  /** kind 为 enum 时的全部取值。 */
  options?: readonly string[]
  /** kind 为 number 时的取值范围（含端点）。 */
  min?: number
  max?: number
}

export const DEFAULT_CONFIG: Config = {
  steamApiKey: '',
  sgdbApiKey: '',
  itadApiKey: '',
  itadApiBase: '',
  steamApiBase: '',
  steamStoreBase: '',
  sgdbApiBase: '',

  priceCurrency: 'CNY',
  priceRegion: 'CN',
  priceCompareRegions: 'NONE',

  fixedPollInterval: 0,
  smartPollIntervals: '1,3,5,10,20,30',
  retryTimes: 3,
  maxGroupSize: 20,
  detailedPollLog: true,

  enableAchievementPoll: true,
  enableSteamStyle: false,
  enableGameStartNotify: true,
  enableGameEndNotify: true,
  enableNetworkFluctuationNotify: true,
  enableUserOnlineNotify: false,
  enableUserOfflineNotify: false,

  notifySendImage: true,
  notifySendText: true,
  notifyQuietHours: '0,0',

  enableProxy: false,
  proxyUrl: '',
  sslCaFile: '',

  fontDownloadEnabled: true,
  fontPackUrl: '',
  fontDownloadTimeoutSec: 600,

  cacheAvatarHours: 24,
  cacheAvatarFrameHours: 720,
  cacheCoverVerticalHours: 0,
  cacheCoverHorizontalHours: 0,

  gameFilterMode: '全部游戏',
  gameFilterIds: '',

  rankPushHour: 8,
  rankPushMinute: 30,

  enableOwnedGamesNotify: false,
  ownedGamesPollInterval: 1800,
  ownedGamesIncludeFree: true,
  ownedGamesMaxPerNotify: 5,
  ownedGamesDailyBudget: 3000,
  ownedGamesIgnoreAppids: '',
  ownedGamesGraceDays: 7,
  ownedGamesNotifyStyle: 'auto',
  ownedGamesAutoCompactThreshold: 3,
  ownedGamesCompactPageSize: 8,
  ownedGamesCompactMaxPages: 3,
  ownedGamesCompactCoverConcurrency: 4,

  adminAuthority: 3,
  memberAuthority: 1,
}

const RELOAD_HINT = '（修改后需重载插件）'
const HOT_HINT = '（可用 /steam set 即时修改）'

export const CONFIG_FIELDS: { [K in keyof Config]: ConfigFieldMeta<Config[K]> } = {
  steamApiKey: {
    kind: 'secret',
    description: 'Steam Web API Key',
    hint: '必填项，请在 https://steamcommunity.com/dev/apikey 获取',
  },
  sgdbApiKey: {
    kind: 'secret',
    description: 'SteamGridDB API Key',
    hint: '必填项，请在 https://www.steamgriddb.com/profile/preferences/api 获取',
  },
  itadApiKey: {
    kind: 'secret',
    description: 'IsThereAnyDeal API Key',
    hint: '可选项，用于游戏搜索、当前价格和历史最低价查询；请在 https://isthereanydeal.com/apps/ 获取' + RELOAD_HINT,
  },
  itadApiBase: {
    kind: 'string',
    description: 'ITAD API 地址',
    hint: '通常留空使用官方 API 地址' + RELOAD_HINT,
  },
  steamApiBase: {
    kind: 'string',
    description: 'Steam Web API 代理地址',
    hint: '可填写反向代理地址，例如 https://steam-api.4oi.site；留空使用官方地址' + RELOAD_HINT,
  },
  steamStoreBase: {
    kind: 'string',
    description: 'Steam 商店代理地址',
    hint: '可填写反向代理地址，例如 https://steam-store.4oi.site；留空使用官方地址' + RELOAD_HINT,
  },
  sgdbApiBase: {
    kind: 'string',
    description: 'SteamGridDB 代理地址',
    hint: '可填写反向代理地址，例如 https://steamgriddb.4oi.site；留空使用官方地址' + RELOAD_HINT,
  },

  priceCurrency: {
    kind: 'enum',
    description: '价格主货币',
    hint: '价格查询卡片展示的主货币；未填写价格对比区1时自动选择对应 Steam 区（如 JPY→日区、USD→美区）',
    options: ['CNY', 'JPY', 'USD', 'EUR', 'GBP', 'KRW', 'RUB', 'UAH', 'TRY', 'PLN', 'BRL', 'INR', 'HKD', 'TWD'],
  },
  priceRegion: {
    kind: 'enum',
    description: '价格对比区1',
    hint: '选择用于查询价格的 Steam 区',
    options: ['CN', 'US', 'JP', 'KR', 'RU', 'UA', 'TR', 'HK', 'TW'],
  },
  priceCompareRegions: {
    kind: 'enum',
    description: '价格对比区2',
    hint: '选择用于价格对比的 Steam 区，选 NONE 则不进行对比',
    options: ['NONE', 'UA', 'US', 'JP', 'KR', 'RU', 'CN', 'TR', 'HK', 'TW'],
  },

  fixedPollInterval: {
    kind: 'number',
    description: '固定轮询间隔（秒）',
    hint: '为0时使用智能轮询，大于0时所有玩家统一固定间隔轮询（如600秒）' + HOT_HINT,
    min: 0,
  },
  smartPollIntervals: {
    kind: 'string',
    description: '智能轮询各状态间隔（分钟）',
    hint: '用逗号分隔，依次为[游戏中,12分钟内,3小时内,24小时内,48小时内,超过48小时]，如 1,3,5,10,20,30' + HOT_HINT,
  },
  retryTimes: {
    kind: 'number',
    description: 'Steam API请求重试次数',
    hint: '每次请求失败后最多重试几次' + HOT_HINT,
    min: 0,
  },
  maxGroupSize: {
    kind: 'number',
    description: '单群最大监控人数',
    hint: '单个群聊最多监控的Steam账号数量，建议≤100，过大易触发Steam限流' + RELOAD_HINT,
    min: 1,
  },
  detailedPollLog: {
    kind: 'boolean',
    description: '详细轮询日志开关',
    hint: '控制台输出完整轮询日志' + RELOAD_HINT,
  },

  enableAchievementPoll: {
    kind: 'boolean',
    description: '成就轮询推送开关',
    hint: '开启后玩家游戏过程中解锁成就会推送通知，关闭则完全不轮询成就' + HOT_HINT,
  },
  enableSteamStyle: {
    kind: 'boolean',
    description: 'Steam列表渲染风格开关',
    hint: '开启后 /steam list、/steamwho、/steam alllist 等列表图片使用新版steam风格；关闭则使用 V3.3.3 原卡片风格（含封面/群号/SteamID/下次轮询）。默认关闭' + RELOAD_HINT,
  },
  enableGameStartNotify: {
    kind: 'boolean',
    description: '游戏开始通知开关',
    hint: '关闭后仅在后台跟踪时长，不发送开始游戏通知' + HOT_HINT,
  },
  enableGameEndNotify: {
    kind: 'boolean',
    description: '游戏结束通知开关',
    hint: '开启后玩家退出游戏会推送结束通知（含游玩时长），关闭则只推送开始游戏' + HOT_HINT,
  },
  enableNetworkFluctuationNotify: {
    kind: 'boolean',
    description: '网络波动通知开关',
    hint: '开启后当检测到网络波动时发送纯文本提醒，关闭则不发送' + HOT_HINT,
  },
  enableUserOnlineNotify: {
    kind: 'boolean',
    description: '用户上线通知开关',
    hint: '默认关闭。开启后监控玩家从离线变为在线时推送「已上线」通知（文本+状态卡图片，受通知图片/文本开关控制）；同一轮检测到开始游玩时不再重复推送。上线检测受轮询间隔影响，通常有 3–30 分钟延迟',
  },
  enableUserOfflineNotify: {
    kind: 'boolean',
    description: '用户下线通知开关',
    hint: '默认关闭。开启后监控玩家从在线变为离线时推送「已离线」通知（文本+状态卡图片，附本次在线时长）；离线需连续 180 秒确认，窗口内回归不推送。Steam隐身状态无法识别',
  },

  notifySendImage: {
    kind: 'boolean',
    description: '通知发送图片开关',
    hint: '勾选则发送开始游玩、游戏结束、成就、上下线状态卡等图片；可与发送文本同时勾选',
  },
  notifySendText: {
    kind: 'boolean',
    description: '通知发送文字开关',
    hint: '勾选则发送文字说明；可与发送图片同时勾选，两项都勾选=图文一起发；两项都关闭时不推送图文通知',
  },
  notifyQuietHours: {
    kind: 'string',
    description: '静默时段（免打扰）',
    hint: '格式「起始小时,结束小时」，整点 0-23：0,8 = 00:00–07:59 不播报；23,8 = 23:00–次日 07:59 不播报；0,0 或两值相同 = 关闭（默认）。只跳过播报，轮询与在线时长统计照常；命中时通知直接丢弃，静默结束后不会补发；非法值按关闭处理。手动 /steam rank_on test 不受影响。时间基准为服务器本地时间',
  },

  enableProxy: {
    kind: 'boolean',
    description: '启用网络代理',
    hint: '开启后插件所有网络请求将走设定的代理（http/https/socks5）' + RELOAD_HINT,
  },
  proxyUrl: {
    kind: 'string',
    description: '代理链接',
    hint: '填写代理IP和端口，如：http://127.0.0.1:7890 或 socks5://127.0.0.1:7890' + RELOAD_HINT,
  },
  sslCaFile: {
    kind: 'string',
    description: '自定义 CA 证书文件',
    hint: '填写宿主环境内 PEM 格式 CA 文件的绝对路径；留空使用系统默认信任链，请勿关闭 TLS 校验' + RELOAD_HINT,
  },

  fontDownloadEnabled: {
    kind: 'boolean',
    description: '启动后自动下载 CJK 字体包',
    hint: '安装包不含字体。开启后插件会在后台优先经国内镜像下载 fonts-bundle，失败再回退 GitHub；关闭则仅使用本地已缓存或系统字体' + RELOAD_HINT,
  },
  fontPackUrl: {
    kind: 'string',
    description: '自定义字体包下载地址',
    hint: '留空则按 GitHub Release 走国内镜像并回退官方地址。填写后只使用该 https 地址，仍按清单 SHA256 校验' + RELOAD_HINT,
  },
  fontDownloadTimeoutSec: {
    kind: 'number',
    description: '字体包下载超时（秒）',
    hint: '单个下载源的读取超时，默认 600 秒（10 分钟）。连接超时固定约 15 秒以便快速换源' + RELOAD_HINT,
    min: 10,
  },

  cacheAvatarHours: {
    kind: 'number',
    description: '头像缓存时间（小时）',
    hint: '0=永不过期，默认24小时（1天）' + RELOAD_HINT,
    min: 0,
  },
  cacheAvatarFrameHours: {
    kind: 'number',
    description: '头像框图片缓存时间（小时）',
    hint: '优先用本地缓存，过期才去社区抓取（支持代理），0=永不过期，默认720小时（30天）' + RELOAD_HINT,
    min: 0,
  },
  cacheCoverVerticalHours: {
    kind: 'number',
    description: 'SGDB竖版封面缓存时间（小时）',
    hint: '0=永不过期，默认0' + RELOAD_HINT,
    min: 0,
  },
  cacheCoverHorizontalHours: {
    kind: 'number',
    description: '横版封面缓存时间（小时）',
    hint: '0=永不过期，默认0' + RELOAD_HINT,
    min: 0,
  },

  gameFilterMode: {
    kind: 'enum',
    description: '游戏过滤模式',
    hint: '全部游戏=监控所有；白名单=仅播报列表中的游戏；黑名单=列表中的游戏不播报' + HOT_HINT,
    options: ['全部游戏', '白名单', '黑名单'],
  },
  gameFilterIds: {
    kind: 'string',
    description: '过滤游戏ID列表',
    hint: '逗号分隔 gameid，如 4315770,431960' + HOT_HINT,
  },

  rankPushHour: {
    kind: 'number',
    description: '每日排行榜推送时间-小时（24小时制）',
    hint: '每日自动推送排行榜的小时数，默认8（即8:30推送）' + RELOAD_HINT,
    min: 0,
    max: 23,
  },
  rankPushMinute: {
    kind: 'number',
    description: '每日排行榜推送时间-分钟',
    hint: '每日自动推送排行榜的分钟数，默认30（即8:30推送）' + RELOAD_HINT,
    min: 0,
    max: 59,
  },

  enableOwnedGamesNotify: {
    kind: 'boolean',
    description: '游戏库新入库播报开关',
    hint: '开启后检测到被监控玩家游戏库新增游戏时推送卡片；首次同步只建立基线不播报' + HOT_HINT,
  },
  ownedGamesPollInterval: {
    kind: 'number',
    description: '游戏库轮询间隔（秒）',
    hint: '游戏库独立轮询间隔，默认 1800 秒（30 分钟），最小 600 秒；与主状态轮询分开一条独立路径',
    min: 0,
  },
  ownedGamesIncludeFree: {
    kind: 'boolean',
    description: '游戏库包含免费游戏',
    hint: '是否包含玩过的免费游戏（include_played_free_games），默认开启' + HOT_HINT,
  },
  ownedGamesMaxPerNotify: {
    kind: 'number',
    description: '单轮最多渲染卡片数',
    hint: '单轮每位玩家最多渲染几张新入库卡片（1-20），超出的新增只发文本；默认 5' + HOT_HINT,
    min: 1,
    max: 20,
  },
  ownedGamesDailyBudget: {
    kind: 'number',
    description: '游戏库每日API预算',
    hint: '每日游戏库相关 Steam API 调用上限（按凌晨4点分界），超出暂停到次日；默认 3000' + HOT_HINT,
    min: 0,
  },
  ownedGamesIgnoreAppids: {
    kind: 'string',
    description: '游戏库忽略的AppID',
    hint: '逗号分隔 appid，这些游戏入库时不播报（如工具/测试软件），默认空' + HOT_HINT,
  },
  ownedGamesGraceDays: {
    kind: 'number',
    description: '游戏库抖动抑制窗口（天）',
    hint: '免费周末等临时入库又移除的游戏，在此窗口内重现不重复播报；默认 7 天' + HOT_HINT,
    min: 0,
  },
  ownedGamesNotifyStyle: {
    kind: 'enum',
    description: '游戏库新入库播报样式',
    hint: 'auto=按本轮新增数量自动选择（默认，达到下方阈值用合并图，否则逐款富卡）；detailed=始终逐款富卡（每款需请求商店详情与评价，API 消耗较高）；compact=始终合并为清单图（仅游戏名+封面缩略图，按每页条数分页）' + HOT_HINT,
    options: ['auto', 'detailed', 'compact'],
  },
  ownedGamesAutoCompactThreshold: {
    kind: 'number',
    description: '自动切换合并图的款数阈值',
    hint: '样式为 auto 时生效：本轮新增达到或超过这个款数就用合并清单图，少于它则逐款发富卡（1-20）。默认 3，即一次入库 3 款及以上自动合并成一张图' + HOT_HINT,
    min: 1,
    max: 20,
  },
  ownedGamesCompactPageSize: {
    kind: 'number',
    description: '简洁图片每页游戏数',
    hint: 'compact 样式下单张图片最多列出几款游戏（1-20），超出一页自动分页；默认 8。注意与「单轮最多渲染卡片数」是两个独立配置：前者只影响简洁模式的每页行数，后者只影响详细模式的富卡数量' + HOT_HINT,
    min: 1,
    max: 20,
  },
  ownedGamesCompactMaxPages: {
    kind: 'number',
    description: '简洁模式单轮最多页数',
    hint: 'compact 样式下单轮最多推送几张分页图（1-10），超出部分本轮不播报但仍记入最近入库；用于防止一次入库上百款时刷屏，默认 3' + HOT_HINT,
    min: 1,
    max: 10,
  },
  ownedGamesCompactCoverConcurrency: {
    kind: 'number',
    description: '简洁图片封面并发数',
    hint: 'compact 样式下同时下载封面缩略图的并发数（1-8），默认 4；网络较慢或频繁触发 Steam 限流时调低' + HOT_HINT,
    min: 1,
    max: 8,
  },

  adminAuthority: {
    kind: 'number',
    description: '管理员指令所需权限等级',
    hint: '平台角色默认映射为群主=4、群管=3、成员=1；加人、开关、配置等管理类指令要求调用者不低于此等级' + RELOAD_HINT,
    min: 1,
    max: 5,
  },
  memberAuthority: {
    kind: 'number',
    description: '查询指令所需权限等级',
    hint: 'list、rank、price 等查询类指令要求调用者不低于此等级' + RELOAD_HINT,
    min: 1,
    max: 5,
  },
}

/** 在控制台与导出中不回显明文的字段。 */
export const SECRET_KEYS = (Object.keys(CONFIG_FIELDS) as ConfigKey[]).filter(
  (key) => CONFIG_FIELDS[key].kind === 'secret',
)

/**
 * 可通过 `/steam set` 即时修改并持久化到数据库覆盖层的键。
 * 其余键（密钥、代理、CA、反代地址、权限等级等）需修改 chatluna.yml 后重载插件。
 */
export const HOT_SETTABLE_KEYS = [
  'fixedPollInterval',
  'smartPollIntervals',
  'retryTimes',
  'enableAchievementPoll',
  'enableGameStartNotify',
  'enableGameEndNotify',
  'enableNetworkFluctuationNotify',
  'enableUserOnlineNotify',
  'enableUserOfflineNotify',
  'notifySendImage',
  'notifySendText',
  'notifyQuietHours',
  'gameFilterMode',
  'gameFilterIds',
  'enableOwnedGamesNotify',
  'ownedGamesPollInterval',
  'ownedGamesIncludeFree',
  'ownedGamesMaxPerNotify',
  'ownedGamesDailyBudget',
  'ownedGamesIgnoreAppids',
  'ownedGamesGraceDays',
  'ownedGamesNotifyStyle',
  'ownedGamesAutoCompactThreshold',
  'ownedGamesCompactPageSize',
  'ownedGamesCompactMaxPages',
  'ownedGamesCompactCoverConcurrency',
] as const satisfies readonly ConfigKey[]

export type HotSettableKey = (typeof HOT_SETTABLE_KEYS)[number]

export function isHotSettableKey(key: string): key is HotSettableKey {
  return (HOT_SETTABLE_KEYS as readonly string[]).includes(key)
}

/** 修改后需要重载插件才生效的键。 */
export const RELOAD_REQUIRED_KEYS: readonly ConfigKey[] = (Object.keys(CONFIG_FIELDS) as ConfigKey[]).filter(
  (key) => !isHotSettableKey(key) && !SECRET_KEYS.includes(key),
)

/**
 * 用默认值补全一份配置。只做浅合并，入参里为 undefined 的键回落到默认值；
 * 完整的校验由宿主在加载插件时依据 Schema 完成。
 */
export function resolveConfig(input?: Partial<Record<ConfigKey, unknown>> | null): Config {
  const result = { ...DEFAULT_CONFIG }
  if (!input) return result
  for (const key of Object.keys(DEFAULT_CONFIG) as ConfigKey[]) {
    const value = input[key]
    if (value !== undefined) {
      (result as Record<string, unknown>)[key] = value
    }
  }
  return result
}

/** 把配置键名转为原 AstrBot 配置里的 snake_case 写法（用于 /steam config 与 /steam set 的提示）。 */
export function toSnakeCase(key: string): string {
  return key.replace(/[A-Z]/g, (char) => `_${char.toLowerCase()}`)
}
