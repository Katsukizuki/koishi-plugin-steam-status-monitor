# chatluna-plugin-steam-status-monitor

> [!NOTE]
> 当前版本面向 **ChatLuna v2 / Cordis 4 内测环境**，尚未发布到公共 npm 或 Koishi 插件市场。请使用私有 registry、本地 `.tgz` 或源码链接方式安装。首版不提供 WebUI，也不自动导入 AstrBot 历史数据。

当前包版本为 **1.0.0**，是 [astrbot_plugin_steam_status_monitor](https://github.com/Maoer233/astrbot_plugin_steam_status_monitor) **v4.13.3** 的 ChatLuna v2 / Cordis 4 原生重写。

包含 Steam 玩家状态监控、游玩会话与排行榜、上下线防抖、成就轮询、价格与史低查询、游戏库新入库播报、11 类图片卡片、35 条指令和 `steam_owned_games` AI 工具。

![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24-339933?logo=node.js&logoColor=white)
![ChatLuna](https://img.shields.io/badge/ChatLuna-v2%20alpha-6C5CE7)
![Cordis](https://img.shields.io/badge/Cordis-4.0.0--rc.12-555555)
![Koishi](https://img.shields.io/badge/Koishi-%5E4.18.11-00B2A9)
![License](https://img.shields.io/badge/License-MIT-blue)

## 目录

- [1. 项目简介与功能特性](#1-项目简介与功能特性)
- [2. 与 AstrBot 原版的核心差异](#2-与-astrbot-原版的核心差异)
- [3. 环境要求与前置准备](#3-环境要求与前置准备)
- [4. 安装与启用](#4-安装与启用)
- [5. 配置说明](#5-配置说明)
- [6. 指令手册与 AI 工具](#6-指令手册与-ai-工具)
- [7. 权限说明](#7-权限说明)
- [8. 数据存储、生命周期与迁移](#8-数据存储生命周期与迁移)
- [9. 演示截图](#9-演示截图)
- [10. 常见问题与故障排查](#10-常见问题与故障排查)
- [11. 开发、测试与打包](#11-开发测试与打包)
- [12. 许可证与致谢](#12-许可证与致谢)

## 1. 项目简介与功能特性

### 1.1 核心特性

- **分群状态监控**：为不同群聊维护独立监控名单、开关、成就开关与 Satori 投递目标。
- **智能轮询与固定轮询**：根据玩家最后在线时间在 6 个档位间动态调整间隔，也可统一固定秒数。
- **游玩会话状态机**：识别开始游戏、切游、结束游戏；切游立即结算上一局，假退出需连续约 180 秒确认，结算时长截止到首次观测到退出的时刻。
- **上下线防抖**：离线需连续 180 秒确认；上线通知受轮询间隔影响，通常有 3–30 分钟延迟。Steam 隐身状态无法识别。
- **排行榜**：按服务器本地时间统计游玩时长，默认每日 08:30 推送昨日排行；每日账本以凌晨 04:00 为日界。
- **成就轮询**：支持成就推送、成就查询黑名单与图片卡片。
- **价格与史低**：支持 Steam 商店搜索、多区价格对比，以及可选的 IsThereAnyDeal 历史最低价。
- **游戏库新入库播报**：独立轮询、首次同步只建立基线、每日 API 预算、临时入库抖动抑制、富卡与合并清单两种样式。
- **11 类图片卡片**：开始游戏（`game_start`）、结束游戏（`game_end`）、成就（`achievement`）、排行榜（`rank`）、Steam 玩家状态列表（`steam_list`）、通用状态卡（`status_card`）、游戏详情（`game_detail`）、新入库富卡（`owned_game`）、新入库合并清单（`owned_games_batch`）、成就黑名单表格（`achievement_blacklist`）、上线/下线状态卡（`presence_card`）。
- **ChatLuna AI 工具**：`steam_owned_games` 只能查询提问者本人绑定的 Steam 游戏库。
- **持久化与热重载**：12 张 Minato 表保存运行数据；模块顶层无可变状态，卸载时停止任务并完成落库。

### 1.2 智能轮询档位

`fixedPollInterval = 0` 时启用智能轮询。`smartPollIntervals` 的 6 个值依次对应以下状态，单位为分钟：

| 玩家状态 | 默认间隔 |
| --- | ---: |
| 正在游戏 | 1 分钟 |
| 最后在线时间在 12 分钟内（含当前在线） | 3 分钟 |
| 12 分钟至 3 小时内 | 5 分钟 |
| 3 至 24 小时内 | 10 分钟 |
| 24 至 48 小时内 | 20 分钟 |
| 超过 48 小时或无 `lastlogoff` | 30 分钟 |

边界值包含在较小档位内；配置不是恰好 6 项时回退默认六档。当 `fixedPollInterval > 0` 时，所有玩家统一使用该固定秒数，智能档位不再生效。

> [!NOTE]
> 主循环按整分钟触发，实际轮询时间会向上对齐到分钟；不足 60 秒的设置也会延到整分钟，因此“固定秒数”不是秒级精确定时。

## 2. 与 AstrBot 原版的核心差异

| 维度 | AstrBot 原版 | 当前 ChatLuna v2 迁移版 |
| --- | --- | --- |
| 运行时 | Python / AstrBot | TypeScript ESM / Node.js 24+ / Cordis 4 / Koishi |
| 指令语法 | `/steam addid` 等空格写法 | 主推 `/steam.addid` 等点号层级写法，同时兼容空格写法 |
| 配置键 | `snake_case` | 全部为 `camelCase`；`steam.set` 额外兼容旧 `snake_case` 键名 |
| 配置规模 | 源版本配置项 | 当前源码共 **53 个配置字段**，其中 26 个支持热更新 |
| 持久化 | JSON 文件 | 12 张 `steam_monitor_*` Minato 表 |
| 图片渲染 | Pillow | `@napi-rs/canvas`，直接输出内存 `Buffer` |
| 网络代理 | 原插件代理逻辑 | 插件独立 `HttpClient`，由 `enableProxy`、`proxyUrl`、`sslCaFile` 控制 |
| 上下线通知 | 纯文本 | 可同时发送文本与状态卡图片 |
| WebUI | AstrBot 管理页 | 首版不提供 |
| 历史数据 | 旧 JSON 数据 | 首版不提供自动导入或迁移工具 |
| QQ 官方面板 | 3 条 `qq菜单*` 指令与专属配置 | 未移植，交由宿主 Satori / Koishi 适配器负责 |

更多移植边界与架构约定见 [docs/porting-conventions.md](./docs/porting-conventions.md)。

## 3. 环境要求与前置准备

### 3.1 运行时与宿主服务

| 项目 | 要求 |
| --- | --- |
| Node.js | `>=24` |
| ChatLuna | `^2.0.0-alpha.0` |
| Cordis | `4.0.0-rc.12` |
| Koishi | `^4.18.11` |
| 数据库 | Minato 数据库服务，默认 SQLite 即可 |
| 必需注入服务 | `koishi`、`database`、`tools`、`timer`、`chat` |
| 渲染依赖 | `@napi-rs/canvas`，目标平台需有对应预编译二进制 |
| 可选 Peer | `@satorijs/core ~4.6.1` |

### 3.2 API Key

| Key | 是否必需 | 获取地址 | 用途 |
| --- | --- | --- | --- |
| Steam Web API Key | **业务必填** | <https://steamcommunity.com/dev/apikey> | 玩家状态、游戏库、成就等 Steam Web API 查询 |
| SteamGridDB API Key | 可选 | <https://www.steamgriddb.com/profile/preferences/api> | 补充竖版封面；未配置时回退 Steam 官方封面 |
| IsThereAnyDeal API Key | 可选 | <https://isthereanydeal.com/apps/> | 游戏搜索、当前价格与历史最低价 |

三个密钥字段均使用 Schema 的 `secret` 角色，控制台与 `/steam.config` 不会回显明文。

### 3.3 代理、TLS 与字体

- 插件使用自己的 `HttpClient`，**不读取 Koishi 全局 HTTP 插件配置，也不读取环境变量代理**。
- 启用 `enableProxy` 后，出站请求走 `proxyUrl`，支持 `http:`、`https:`、`socks:`、`socks4:`、`socks4a:`、`socks5:`、`socks5h:`。
- 自定义 CA 通过 `sslCaFile` 指定宿主环境内的 PEM 文件；留空使用系统信任链。**不要关闭 TLS 校验。**
- 安装包不包含 CJK 字体。默认会在后台下载字体包，失败时按配置回退；自定义 `fontPackUrl` 仍会执行 SHA256 校验。
- 配置代理后，字体下载也走插件代理，不再使用默认的国内 GitHub 镜像链路。

## 4. 安装与启用

### 4.1 方式一：私有 registry 或本地 `.tgz`

如果私有 registry 中已存在该包：

```bash
npm install chatluna-plugin-steam-status-monitor
```

否则在迁移版源码目录构建并打包：

```bash
npm install
npm run pack
```

`pack` 脚本会先执行构建，再生成 tarball。

产物位于：

```text
dist/chatluna-plugin-steam-status-monitor.tgz
```

在 ChatLuna 实例目录安装该 tarball：

```bash
npm install /path/to/chatluna-plugin-steam-status-monitor.tgz
```

> [!WARNING]
> 私有 registry Token 只写入用户级 `~/.npmrc`，不要提交到插件仓库。当前工作区的 `.npmrc` 使用 `legacy-peer-deps=true`，仅因为内测 peer 依赖尚不可解析；依赖到位后应删除该设置并重新安装。

### 4.2 方式二：源码构建与本地链接

在已取得的迁移版源码目录执行：

```bash
npm install
npm run build
npm link
```

然后在 ChatLuna 实例目录执行：

```bash
npm link chatluna-plugin-steam-status-monitor
```

### 4.3 在 `chatluna.yml` 中启用

ChatLuna v2 的 `chatluna.yml` 是插件条目列表，不是 v1 的 `plugins` 映射。将以下片段合并到实例现有配置中，不要覆盖其他插件：

```yaml
- id: steam-status-monitor
  name: chatluna-plugin-steam-status-monitor
  config:
    # 业务必填
    steamApiKey: "YOUR_STEAM_API_KEY"

    # 可选
    sgdbApiKey: ""
    itadApiKey: ""

    # 价格
    priceCurrency: CNY
    priceRegion: CN
    priceCompareRegions: NONE

    # 轮询
    fixedPollInterval: 0
    smartPollIntervals: "1,3,5,10,20,30"
    retryTimes: 3
    maxGroupSize: 20

    # 通知
    notifySendText: true
    notifySendImage: true
    notifyQuietHours: "0,0"
    enableAchievementPoll: true
    enableUserOnlineNotify: false
    enableUserOfflineNotify: false

    # 游戏库
    enableOwnedGamesNotify: false
    ownedGamesPollInterval: 1800
    ownedGamesNotifyStyle: auto
    ownedGamesDailyBudget: 3000

    # 排行
    rankPushHour: 8
    rankPushMinute: 30

    # 权限：群主=4、群管=3、成员=1
    adminAuthority: 3
    memberAuthority: 1

    # 代理与 TLS（不要关闭证书校验）
    enableProxy: false
    proxyUrl: ""
    sslCaFile: ""

    # 字体
    fontDownloadEnabled: true
    fontDownloadTimeoutSec: 600
```

完整示例见 [chatluna.example.yml](./chatluna.example.yml)。

### 4.4 5 分钟快速开始

1. 配置 `steamApiKey` 并重载插件。
2. 在目标群聊添加监控对象：

   ```text
   /steam.addid 76561198000000000
   ```

   也支持 Steam 个人资料链接、自定义个人资料名或好友码等可解析形式。

3. 开启本群监控：

   ```text
   /steam.on
   ```

4. 查看本群状态列表：

   ```text
   /steam.list
   ```

5. 如需推送到其他群，可在目标群执行：

   ```text
   /steam.push_group 76561198000000000
   ```

## 5. 配置说明

配置字段的唯一数据源是 [src/config.ts](./src/config.ts)，宿主 Schema 由该文件机械生成。当前共 **53 个字段**：**26 个支持 `/steam.set` 热更新**，其余 27 个需修改 `chatluna.yml` 或控制台配置后重载插件。

下表“生效方式”中：

- **热更新**：通过 `/steam.set` 修改并写入数据库覆盖层。
- **重载**：修改 `chatluna.yml` 或控制台配置后重载插件。

### 5.1 凭据与上游地址

| 配置键 | 类型 / 取值 | 默认值 | 生效方式 | 说明 |
| --- | --- | --- | --- | --- |
| `steamApiKey` | `string`，`secret` | `""` | 重载 | **业务必填**，Steam Web API Key |
| `sgdbApiKey` | `string`，`secret` | `""` | 重载 | 可选，SteamGridDB Key；未填写时回退 Steam 官方竖版/横版封面 |
| `itadApiKey` | `string`，`secret` | `""` | 重载 | 可选，IsThereAnyDeal Key，用于搜索与史低 |
| `itadApiBase` | `string` | `""` | 重载 | ITAD API 根地址，留空走官方 |
| `steamApiBase` | `string` | `""` | 重载 | Steam Web API 反向代理根地址，留空走官方 |
| `steamStoreBase` | `string` | `""` | 重载 | Steam 商店反向代理根地址，留空走官方 |
| `sgdbApiBase` | `string` | `""` | 重载 | SteamGridDB 反向代理根地址，留空走官方 |

### 5.2 价格查询

| 配置键 | 类型 / 取值 | 默认值 | 生效方式 | 说明 |
| --- | --- | --- | --- | --- |
| `priceCurrency` | `CNY`/`JPY`/`USD`/`EUR`/`GBP`/`KRW`/`RUB`/`UAH`/`TRY`/`PLN`/`BRL`/`INR`/`HKD`/`TWD` | `"CNY"` | 重载 | 价格卡主货币 |
| `priceRegion` | `CN`/`US`/`JP`/`KR`/`RU`/`UA`/`TR`/`HK`/`TW` | `"CN"` | 重载 | 价格对比区 1 |
| `priceCompareRegions` | `NONE` 或上述 9 个区 | `"NONE"` | 重载 | 价格对比区 2；`NONE` 表示不对比 |

### 5.3 轮询与日志

| 配置键 | 类型 / 取值 | 默认值 | 生效方式 | 说明 |
| --- | --- | --- | --- | --- |
| `fixedPollInterval` | 整数，`>=0` | `0` | 热更新 | 固定轮询秒数；`0` 使用智能轮询，实际按整分钟对齐 |
| `smartPollIntervals` | 逗号分隔的 6 个整数 | `"1,3,5,10,20,30"` | 热更新 | 智能轮询 6 档分钟数 |
| `retryTimes` | 整数，`>=0` | `3` | 热更新 | Steam API 失败重试次数 |
| `maxGroupSize` | 整数，`>=1` | `20` | 重载 | 单群主监控人数上限 |
| `detailedPollLog` | `boolean` | `true` | 重载 | 控制台详细轮询日志 |

### 5.4 功能开关与通知

| 配置键 | 类型 | 默认值 | 生效方式 | 说明 |
| --- | --- | --- | --- | --- |
| `enableAchievementPoll` | `boolean` | `true` | 热更新 | 成就周期轮询推送开关；关闭后会话结束仍可能触发一次补偿查询 |
| `enableSteamStyle` | `boolean` | `false` | 重载 | 列表图使用新版 Steam 风格；关闭时使用原卡片风格 |
| `enableGameStartNotify` | `boolean` | `true` | 热更新 | 开始游戏通知 |
| `enableGameEndNotify` | `boolean` | `true` | 热更新 | 结束游戏通知 |
| `enableNetworkFluctuationNotify` | `boolean` | `true` | 热更新 | 约 180 秒网络波动通知 |
| `enableUserOnlineNotify` | `boolean` | `false` | 热更新 | 上线通知，可发送文本与状态卡 |
| `enableUserOfflineNotify` | `boolean` | `false` | 热更新 | 下线通知，连续 180 秒确认 |
| `notifySendImage` | `boolean` | `true` | 热更新 | 通知图片开关 |
| `notifySendText` | `boolean` | `true` | 热更新 | 通知文字开关 |
| `notifyQuietHours` | `string` | `"0,0"` | 热更新 | 静默时段 `起始小时,结束小时`，支持跨午夜；命中即丢弃、不补发 |

`notifySendImage` 与 `notifySendText` 可独立开关；两者都关闭时不推送图文通知，但轮询和时长统计仍继续。静默时段按服务器本地时间计算，非法值按关闭处理。排行榜日推与 `/steam.rank_on test` 不受静默时段影响。

### 5.5 网络与 TLS

| 配置键 | 类型 | 默认值 | 生效方式 | 说明 |
| --- | --- | --- | --- | --- |
| `enableProxy` | `boolean` | `false` | 重载 | 启用插件独立出站代理 |
| `proxyUrl` | `string` | `""` | 重载 | 代理地址，支持 HTTP/HTTPS 与 SOCKS4/4a/5/5h；日志中脱敏 |
| `sslCaFile` | `string` | `""` | 重载 | 自定义 PEM CA 文件路径，支持 `~`；始终保持 TLS 校验 |

### 5.6 字体包

| 配置键 | 类型 / 取值 | 默认值 | 生效方式 | 说明 |
| --- | --- | --- | --- | --- |
| `fontDownloadEnabled` | `boolean` | `true` | 重载 | 启动后后台下载 CJK 字体包 |
| `fontPackUrl` | `string` | `""` | 重载 | 自定义 `https://` 字体包地址，仍校验 SHA256 |
| `fontDownloadTimeoutSec` | 整数，`>=10` | `600` | 重载 | 单个下载源的整体超时秒数 |

### 5.7 媒体缓存

| 配置键 | 类型 / 取值 | 默认值 | 生效方式 | 说明 |
| --- | --- | --- | --- | --- |
| `cacheAvatarHours` | 整数，`>=0` | `24` | 重载 | 头像缓存小时数；`0` 永不过期 |
| `cacheAvatarFrameHours` | 整数，`>=0` | `720` | 重载 | 头像框缓存小时数，默认 30 天；`0` 永不过期 |
| `cacheCoverVerticalHours` | 整数，`>=0` | `0` | 重载 | 竖版封面缓存小时数；`0` 永不过期 |
| `cacheCoverHorizontalHours` | 整数，`>=0` | `0` | 重载 | 横版封面缓存小时数；当前实现中本地存在即直接复用，实际不会因该值过期 |

### 5.8 游戏过滤与排行榜

| 配置键 | 类型 / 取值 | 默认值 | 生效方式 | 说明 |
| --- | --- | --- | --- | --- |
| `gameFilterMode` | `全部游戏`/`白名单`/`黑名单` | `"全部游戏"` | 热更新 | 游戏过滤模式 |
| `gameFilterIds` | `string` | `""` | 热更新 | 逗号分隔过滤 AppID |
| `rankPushHour` | 整数，`0–23` | `8` | 重载 | 每日昨日排行推送小时，服务器本地时间 |
| `rankPushMinute` | 整数，`0–59` | `30` | 重载 | 每日昨日排行推送分钟，服务器本地时间 |

> [!IMPORTANT]
> `rankPushHour` 与 `rankPushMinute` **不支持 `/steam.set` 热更新**。修改后必须重载插件。

### 5.9 游戏库新入库

| 配置键 | 类型 / 取值 | 默认值 | 生效方式 | 说明 |
| --- | --- | --- | --- | --- |
| `enableOwnedGamesNotify` | `boolean` | `false` | 热更新 | 新入库播报总开关；热开启会立即启动独立循环 |
| `ownedGamesPollInterval` | 整数，Schema `>=0`，业务下限 `600` | `1800` | 热更新 | 游戏库独立轮询间隔秒数 |
| `ownedGamesIncludeFree` | `boolean` | `true` | 热更新 | 是否包含玩过的免费游戏 |
| `ownedGamesMaxPerNotify` | 整数，`1–20` | `5` | 热更新 | `detailed` 模式单轮最多富卡数 |
| `ownedGamesDailyBudget` | 整数，`>=0` | `3000` | 热更新 | 每日游戏库 API 预算，凌晨 04:00 分界 |
| `ownedGamesIgnoreAppids` | `string` | `""` | 热更新 | 逗号分隔忽略 AppID |
| `ownedGamesGraceDays` | 整数，`>=0` | `7` | 热更新 | 临时入库抖动抑制天数 |
| `ownedGamesNotifyStyle` | `auto`/`detailed`/`compact` | `"auto"` | 热更新 | 自动、逐款富卡或合并清单 |
| `ownedGamesAutoCompactThreshold` | 整数，`1–20` | `3` | 热更新 | `auto` 切换合并图的款数阈值 |
| `ownedGamesCompactPageSize` | 整数，`1–20` | `8` | 热更新 | `compact` 单张图最多游戏数 |
| `ownedGamesCompactMaxPages` | 整数，`1–10` | `3` | 热更新 | `compact` 单轮最多分页图数 |
| `ownedGamesCompactCoverConcurrency` | 整数，`1–8` | `4` | 热更新 | `compact` 封面下载并发数 |

`ownedGamesMaxPerNotify` 与 `ownedGamesCompactPageSize` 是独立限制：前者控制 `detailed` 富卡数量，后者控制 `compact` 每图行数。

### 5.10 指令权限

| 配置键 | 类型 / 取值 | 默认值 | 生效方式 | 说明 |
| --- | --- | --- | --- | --- |
| `adminAuthority` | 整数，`1–5` | `3` | 重载 | 管理类指令所需权限等级 |
| `memberAuthority` | 整数，`1–5` | `1` | 重载 | 查询类指令所需权限等级 |

### 5.11 运行时热更新

以下 26 个键支持 `/steam.set`：

```text
fixedPollInterval
smartPollIntervals
retryTimes
enableAchievementPoll
enableGameStartNotify
enableGameEndNotify
enableNetworkFluctuationNotify
enableUserOnlineNotify
enableUserOfflineNotify
notifySendImage
notifySendText
notifyQuietHours
gameFilterMode
gameFilterIds
enableOwnedGamesNotify
ownedGamesPollInterval
ownedGamesIncludeFree
ownedGamesMaxPerNotify
ownedGamesDailyBudget
ownedGamesIgnoreAppids
ownedGamesGraceDays
ownedGamesNotifyStyle
ownedGamesAutoCompactThreshold
ownedGamesCompactPageSize
ownedGamesCompactMaxPages
ownedGamesCompactCoverConcurrency
```

示例：

```text
/steam.set fixedPollInterval 600
/steam.set notifyQuietHours 23,8
/steam.set ownedGamesNotifyStyle compact
/steam.config
```

`/steam.set` 同时接受 `camelCase` 与旧版 `snake_case` 键名，结果写入 `steam_monitor_setting` 表。有效配置优先级为：

```text
chatluna.yml / 控制台基础配置 < steam_monitor_setting 数据库覆盖层
```

因此通过 `/steam.set` 修改后，`chatluna.yml` 中的值不会自动变化；`/steam.config` 显示的是覆盖后的有效配置，并始终隐藏三个 API Key。

## 6. 指令手册与 AI 工具

### 6.1 指令前缀与点号语法

> [!NOTE]
> - 本文统一使用 `/steam.<子指令>` 作为主写法，例如 `/steam.addid`、`/steam.on`、`/steam.list`。
> - 前导 `/` 取决于宿主指令前缀配置；当前解析器支持 `/`、`.`、`。`、`／` 或无前缀。
> - 点号与空格写法等价：`/steam.list` 与 `/steam list` 均可使用。
> - `/steamwho`、`/在干嘛`、`/steam清除缓存` 是独立顶层指令，不是 `steam.*` 子指令。
> - 内置帮助或参数错误提示目前仍可能显示 `/steam addid` 等空格写法，与本文点号写法等价。

当前共注册 **35 条指令**：32 条 `steam.*` 子指令，以及 `/steamwho`、`/在干嘛`、`/steam清除缓存` 3 条顶层指令；另有 `/steam` 根命令容器，单独发送会列出子命令。35 条指令中，24 条为管理指令，11 条为成员指令。权限列中，“管理”要求调用者达到 `adminAuthority`，“成员”要求达到 `memberAuthority`。

### 6.2 监控与群组管理

| 指令 | 权限 | 用途 |
| --- | --- | --- |
| `/steam.on` | 管理 | 启动本群监控并建立基线 |
| `/steam.off` | 管理 | 彻底停止本群监控 |
| `/steam.addid <SteamID/链接/好友码> [@用户] [备注]` | 管理 | 添加监控对象，可绑定平台用户；首参数支持逗号分隔多个 |
| `/steam.delid <SteamID/链接/好友码> [群号]` | 管理 | 删除监控对象及关联路由，可指定群 |
| `/steam.clear_groupids <群号>` | 管理 | 删除指定群全部监控对象 |
| `/steam.clear_allids` | 管理 | 删除所有群全部监控对象 |
| `/steam.push_group <SteamID>` | 管理 | 将本群加入指定 SteamID 的联动推送组 |
| `/steam.delpush_group <SteamID> [群号]` | 管理 | 将当前群或指定群移出联动推送组 |
| `/steam.BL [AppID...]` | 管理 | 强制游戏黑名单；无参数查看，支持 `list` / `del` |
| `/steam.achievement_blacklist [list [text] [页码]]` | 管理 | 查看或管理成就查询黑名单，支持 `names` / `del [AppID...\|all]` |
| `/steam.achievement_on` | 管理 | 开启本群成就推送 |
| `/steam.achievement_off` | 管理 | 关闭本群成就推送 |
| `/steam.set <参数> <值>` | 管理 | 热更新配置 |
| `/steam.rs` | 管理 | 清除运行状态并重新初始化 |

> [!WARNING]
> `/steam.clear_allids` 会删除所有群聊的全部监控对象，执行前请确认影响范围。

### 6.3 状态、排行与游戏库查询

| 指令 | 权限 | 用途 |
| --- | --- | --- |
| `/steam.list` | 成员 | 本群玩家状态列表卡 |
| `/steam.alllist [img\|text]` | 管理 | 所有群玩家状态列表，默认图片 |
| `/steam.rank [week\|month\|天数]` | 成员 | 本群游玩排行，默认今日 |
| `/steam.allrank [week\|month\|天数]` | 管理 | 所有群游玩排行，默认今日 |
| `/steam.rank_on [all\|list\|test\|del [群号]]` | 管理 | 每日排行推送管理；无参数开启本群，`test` 推送昨日排行 |
| `/steam.game <AppID>` | 成员 | Steam 游戏详情卡 |
| `/steamwho [@用户\|QQ\|OpenID]` | 成员 | 查询绑定玩家状态 |
| `/在干嘛 [@用户\|QQ\|OpenID]` | 成员 | `steamwho` 的中文别名 |
| `/steam.openbox <SteamID/链接/好友码>` | 成员 | 查看 Steam API 原始摘要 |
| `/steam.mygames [关键词]` | 成员 | 查询本人绑定的游戏库，文本最多展示 10 条匹配 |
| `/steam.syncgames [now]` | 管理 | 手动同步游戏库；`now` 包含新增播报，否则仅更新基线 |
| `/steam.config` | 成员 | 查看脱敏后的有效配置 |
| `/steam.help` | 成员 | 显示指令帮助 |

### 6.4 价格与商店查询

| 指令 | 权限 | 用途 |
| --- | --- | --- |
| `/steam.price <游戏名或 Steam 链接>` | 成员 | 价格查询；多个匹配时等待候选序号 |
| `/steam.px <游戏名或 Steam 链接>` | 成员 | 价格查询快捷版，直接返回第一条匹配 |

多结果价格查询会记录当前会话的候选列表。请在 **180 秒内**回复纯数字序号；仅同一平台、机器人、会话与用户的有效候选会被消费，其他数字消息不会干扰主对话流。

### 6.5 黑名单、字体、缓存与渲染自检

| 指令 | 权限 | 用途 |
| --- | --- | --- |
| `/steam.fonts [download\|clean]` | 管理 | 查看或管理字体包 |
| `/steam清除缓存` | 管理 | 清除头像、头像框与封面缓存；不能写成 `/steam.清除缓存` |
| `/steam.test_achievement_render <SteamID> <gameid> [数量]` | 管理 | 成就卡渲染自检，数量默认 `3` |
| `/steam.test_game_start_render <SteamID> <gameid>` | 管理 | 开始游戏卡渲染自检 |
| `/steam.test_game_end_render <SteamID> <gameid> [时长分钟] [结束时间] [提示]` | 管理 | 结束卡自检；时长默认 `120`，结束时间默认当前，提示默认自动生成 |
| `/steam.test_owned_render <SteamID> <AppID> [plain]` | 管理 | 新入库卡自检；`plain` 跳过商店富卡数据 |

额外别名：

```text
steam.bl
steam.achievement_bl
steam.achbl
steam.ABL
steam.abl
```

### 6.6 ChatLuna AI 工具：`steam_owned_games`

| 参数 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `query` | `string` | `""` | 游戏名关键词，忽略大小写做子串匹配；空查询返回总数与最近入库 |
| `offset` | `integer` | `0` | 分页偏移，运行时截断为不小于 `0` 的整数 |
| `limit` | `integer` | `20` | 每页数量，运行时限制在 `1–50` |

工具元数据：只读、可并行，超时 30 秒。工具严格从 `call.actor.user` 与 `call.location.platform` 构造 `platform:userId`，只能查询**提问者本人**已绑定的游戏库，不能通过参数指定其他用户；未绑定用户会直接返回错误。

## 7. 权限说明

### 7.1 平台角色映射

宿主将平台角色映射为以下权限等级：

| 平台角色 / 标识 | 权限等级 |
| --- | ---: |
| `owner` / `guild_owner` / `群主` / `4` | 4 |
| `admin` / `guild_admin` / `manager` / `群管` / `3` | 3 |
| 普通成员 | 1 |

指令鉴权规则为：

```text
实际权限等级 >= 指令所需等级
```

管理类指令使用 `adminAuthority`（默认 `3`），查询类指令使用 `memberAuthority`（默认 `1`）。因此默认配置下，群主与群管可执行管理指令，普通成员可执行查询指令。

### 7.2 群聊与私聊限制

当前私聊会话固定返回 `authority = 1`，并忽略私聊事件中携带的群主/管理员角色。默认 `adminAuthority = 3` 时，**私聊无法执行管理类指令**；若 `memberAuthority > 1`，成员指令也会被拒绝。

把 `adminAuthority` 调整为 `1` 可以解除等级门槛，但私聊的投递目标为空、`groupId` 为 `default`，依赖有效群号的指令仍可能无法在私聊中使用。需要跨群管理时，请在对应群聊中由具备权限的成员执行。

## 8. 数据存储、生命周期与迁移

### 8.1 Minato 数据库表

所有表名均使用 `steam_monitor_` 前缀。AppID 与 SteamID 按字符串存储，避免 17 位 ID 精度丢失。

| 表名 | 主键 | 用途 |
| --- | --- | --- |
| `steam_monitor_group` | `groupId` | 分群监控/成就开关与 Satori 投递目标四元组 |
| `steam_monitor_player` | `['groupId', 'steamId']` | 主监控名单与副群联动路由 |
| `steam_monitor_binding` | `['platform', 'userId']` | 跨平台隔离的用户绑定；纯备注使用 `__remark:<steamid>` |
| `steam_monitor_player_state` | `['groupId', 'steamId']` | 玩家快照、退出次数、最近游戏与更新时间 |
| `steam_monitor_session` | `['groupId', 'steamId']` | 游玩会话状态机与 180 秒假退出确认 |
| `steam_monitor_presence` | `steamId` | 全局上下线状态与 180 秒离线防抖 |
| `steam_monitor_play_daily` | `['day', 'steamId', 'gameId']` | 凌晨 04:00 日界的每日游玩时长账本 |
| `steam_monitor_session_record` | `sessionId` | 已结算单局游玩历史流水 |
| `steam_monitor_owned_games` | `steamId` | 游戏库快照、抖动抑制状态与补发队列 |
| `steam_monitor_achievement_blacklist` | `appId` | 成就查询自动/手动黑名单 |
| `steam_monitor_rank_push` | `groupId` | 每日排行榜推送订阅群 |
| `steam_monitor_setting` | `key` | `/steam.set` 热更新配置覆盖层 |

### 8.2 本地磁盘目录

运行时数据根目录：

```text
<basePath>/data/steam-monitor/
```

`basePath` 依次回退到 `ctx.basePath`、`ctx.baseDir`、`ctx.baseUrl` 或 `process.cwd()`。目录结构：

```text
data/steam-monitor/
├── fonts/                 # 已安装字体与 manifest.local.json
├── avatars/               # 头像缓存
├── avatar_frames/         # 头像框缓存
├── covers_v/              # 竖版封面缓存
└── covers_h/              # 横版封面缓存
```

`covers/` 是旧封面缓存类遗留路径，当前宿主运行时未实例化该类；`/steam清除缓存` 仍会尝试清理它。字体安装过程中还会临时使用 `fonts/.download/`，完成后写入 `fonts/manifest.local.json`。

插件内置静态资产位于包内 `assets/`，包括字体清单、能力清单与示例图片。日志走宿主 `ctx.logger`，API Key 与代理凭据会脱敏；卡片直接输出内存 `Buffer`，不再落盘临时 PNG。

### 8.3 写入与生命周期

- 名单、开关、绑定与投递目标即时落库。
- 玩家状态、会话与排行账本按约 300 秒节流写入；在线状态变化立即写库。
- 启动后恢复已开启且具有投递目标的群。
- 停机超过 1 小时的旧状态只刷新基线，不补发历史通知。
- 数据库读取失败时取消启动并跳过后续写入，避免用空快照覆盖现有数据。
- 卸载时停止主轮询与游戏库循环，取消会话/成就后台任务，并等待数据库写入完成。

### 8.4 从 AstrBot 旧版迁移

首版**不提供旧 JSON 自动导入或迁移工具**。不要把旧版 `.json` 直接放入 `data/steam-monitor/` 并期望自动生效。

迁移建议：

1. 备份旧插件数据与当前 Minato 数据库。
2. 在新实例中重新配置 API Key、代理与权限。
3. 使用 `/steam.addid` 重建监控名单，并重新执行 `/steam.on`。
4. 如需彻底清理，先备份后再手动处理 `steam_monitor_*` 表和 `data/steam-monitor/` 目录。

## 9. 演示截图

以下图片来自仓库 `assets/images/`，用于展示消息形态；实际渲染以当前版本为准。

| 开始游戏 | 结束游戏 |
| --- | --- |
| ![开始游戏](./assets/images/str.png) | ![结束游戏](./assets/images/stop.png) |

| 玩家列表 | 价格卡片 |
| --- | --- |
| ![玩家列表](./assets/images/list.png) | ![价格卡片](./assets/images/price.png) |

| 新入库播报 | 成就解锁 |
| --- | --- |
| ![新入库播报](./assets/images/owned_games.png) | ![成就解锁](./assets/images/achievement.png) |

## 10. 常见问题与故障排查

### 卡片中文显示为方框或缺字

按顺序检查：

1. 在群内执行 `/steam.fonts` 查看字体状态。
2. 确认 `fontDownloadEnabled: true`，必要时执行 `/steam.fonts download`。
3. 检查 `<basePath>/data/steam-monitor/fonts/` 是否有字体文件与 `manifest.local.json`。
4. 网络受限时配置可用的 `fontPackUrl`，或通过 `enableProxy` / `proxyUrl` 出站。

### Steam API 返回 429 或频繁超时

- 调大 `fixedPollInterval`，或调大智能轮询各档间隔。
- 降低 `maxGroupSize` 与 `ownedGamesCompactCoverConcurrency`。
- 检查 `retryTimes`、代理稳定性与上游反代地址。
- 游戏库播报注意 `ownedGamesDailyBudget`，避免短时间大量请求。

### 重启后没有自动恢复推送

确认目标群已保存投递目标且监控处于开启状态。新实例或未执行过 `/steam.on` / `/steam.addid` 的群不会仅凭名单自动获得 Satori 投递四元组。

### 私聊无法执行管理指令

这是当前权限设计：私聊固定 `authority = 1`，默认 `adminAuthority = 3`。请在群聊内由群主或群管执行管理操作。

### `/steam.set` 修改后，`chatluna.yml` 没有变化

这是预期行为。热更新写入 `steam_monitor_setting` 覆盖层，不会反写 YAML。使用 `/steam.config` 查看有效配置。

### 修改排行榜推送时间后没有生效

`rankPushHour` 与 `rankPushMinute` 不支持热更新。修改 `chatluna.yml` 后必须重载插件；时间按服务器本地时区计算。

### 未配置 SteamGridDB Key 是否影响使用

不影响核心功能。未配置 `sgdbApiKey` 时，竖版封面会回退 Steam 官方 `library_capsule_2x` 与横版封面。

### 价格查询有多个结果

在 180 秒内回复候选序号即可。候选仅对发起查询的当前会话和用户有效。

### QQ 官方机器人场景无法绑定或查询

QQ 官方平台通常使用 OpenID 作为用户标识，且**区分大小写**。绑定与查询时必须使用完全一致的 OpenID；群/用户标识由宿主适配器负责。

### 为什么内置帮助仍显示空格写法

点号与空格写法在当前版本等价。内置 `usage` 文案仍保留 `/steam addid` 等空格格式，README 主推 `/steam.addid` 点号层级写法。

### 是否支持 WebUI 或旧数据自动导入

首版均不支持。当前不提供自定义 WebUI，也不提供 AstrBot JSON 历史数据导入工具。

## 11. 开发、测试与打包

### 11.1 分层架构

```text
src/
├── domain/           # 纯函数与领域模型
├── application/      # 业务编排、指令处理、配置覆盖
├── infrastructure/   # HTTP、Steam/ITAD/SGDB、字体、缓存、渲染
├── host/             # Cordis / ChatLuna / Koishi / Satori 接线
├── config.ts         # 配置字段、默认值与热更新白名单
└── index.ts          # 插件入口
```

依赖方向：

```text
host → application → infrastructure → domain
```

运行时状态归属于 `apply` 创建的对象图，不使用模块级可变单例，以满足 ChatLuna v2 热重载要求。详细约定见 [docs/porting-conventions.md](./docs/porting-conventions.md)。

### 11.2 本地开发命令

在工作区根目录执行。若系统 Node 不是 24，可使用仓库内 `.tools/node24` 或安装 Node.js 24：

```bash
npm install
npm run typecheck
npm test
npm run test:render
npm run build
npm run pack
```

- `npm run typecheck`：类型检查，包含测试代码。
- `npm test`：运行全部 Vitest 测试。
- `npm run test:render`：仅运行渲染相关测试。
- `npm run build`：清理并编译到 `lib/`。
- `npm run pack`：生成本地 tarball，不会发布。

测试使用假时钟、脚本化 HTTP 与内存/Minato 替身，不需要真实 API Key，也不访问真实网络。

### 11.3 部署与文档维护

```bash
npm run deploy -- user@host:/remote/path
```

`deploy` 仅通过 `scp` 上传产物，不会在远端自动安装或重启服务。

当以下内容变化时，应在同一提交中同步更新本 README 与 [chatluna.example.yml](./chatluna.example.yml)：

- `src/config.ts` 的字段、默认值、取值范围或热更新白名单；
- `commandCatalog.ts` 的指令、参数、别名或点号解析规则；
- Minato 表结构、运行时路径或数据迁移方式；
- Node.js、ChatLuna、Cordis、Koishi 或 Canvas 依赖要求。

## 12. 许可证与致谢

本项目沿用 **MIT License**，版权信息见 [LICENSE](./LICENSE)。

感谢 AstrBot 原插件作者 [@Maoer233](https://github.com/Maoer233) 与社区贡献者提供的原始功能与测试契约。本迁移版以 [astrbot_plugin_steam_status_monitor v4.13.3](https://github.com/Maoer233/astrbot_plugin_steam_status_monitor) 为移植基准。
