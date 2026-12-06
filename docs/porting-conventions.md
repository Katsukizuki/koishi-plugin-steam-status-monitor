# 移植约定

本插件是 [astrbot_plugin_steam_status_monitor](https://github.com/Maoer233/astrbot_plugin_steam_status_monitor) v4.13.3
从 Python / AstrBot 到 TypeScript / ChatLuna v2 的移植。只读源码副本不包含在本仓库中，移植时以对应上游版本为准。
移植时以它的代码与测试为准；行为契约的出处见各模块头部的注释。

## 分层与依赖方向

```
domain/          纯函数，零依赖（不 import node 内置模块以外的任何东西）
application/     业务编排；只依赖 domain、自己的 ports/ 以及 infrastructure 暴露的接口
infrastructure/  HTTP、Steam / ITAD / SGDB 客户端、字体包、媒体缓存、渲染；只依赖公共 npm 包
host/            唯一允许 import cordis / @chatluna/* / koishi / satori 的目录
```

依赖只能向下：`host → application → infrastructure → domain`。同层之间不互相引用对方的实现细节。

## 运行时状态

ChatLuna v2 的热重载要求 `apply` 可以被反复调用，因此：

- **模块顶层不放可变状态**（没有模块级的 `let`、`Set`、`Map`、单例）。
- 一切可变状态归属于在 `apply` 里创建的对象图（运行时、服务实例）。
- 时间、定时器、日志、HTTP、随机数等外部效果一律经由注入的依赖：
  - `Clock` / `Scheduler`：`src/application/ports/clock.ts`
  - `Logger`：`src/infrastructure/logging/logger.ts`
  - `HttpTransport`：`src/infrastructure/http/client.ts`
  - `SecretRedactor`：`src/infrastructure/logging/redact.ts`
- 卸载时必须能停掉所有定时器、取消所有在途请求并完成落库。

## 语言与模块

- TypeScript 严格模式，输出 ESM（`"type": "module"`）。相对导入**必须带 `.js` 扩展名**，类型用 `import type`。
- ChatLuna v2 的声明文件使用 Bundler 风格解析，因此 `moduleResolution` 使用 `Bundler`；这与远程实例的真实 `@chatluna/*` 包对齐。
- Koishi 4 的 `ctx.command('steam help')` 不会自动创建子命令；必须先建 `steam` 根命令，再用 `root.subcommand('help')` 注册，才能保持 `/steam help` 空格语法。
- 当前 v2 兼容层可能只触发根命令 action；`steam` 根 action 因此保留手动分发兜底，并用会话标记防止根/子 action 重复执行。
- 点号别名（`/steam.list`、`/steam.on`）在指令解析前统一归一化为空格语法，与旧写法共用同一 handler 和权限检查。
- 每个文件以一段简短的中文注释开头，说明职责，以及对应原插件的哪个文件。
- 标识符用 camelCase；与原 Python 名字的对应关系不明显时在注释里写出原名。
- 面向用户的中文文案（通知、提示、错误信息）保持与原插件逐字一致。
- 对外可见的常量（阈值、窗口、上限）保留原值并注明来源。

## Python 语义

原插件的边界行为依赖若干 Python 隐含语义，一律使用 `src/domain/pyCompat.ts` 里的等价实现，不要重新发明：

| Python | 用途 | TS |
| --- | --- | --- |
| `v or ""` | 假值（含数字 0）变空串 | `pyStrOrEmpty(v)` |
| `str(v)` | 含 None / True / False | `pyStr(v)` |
| `int(v)` | 只接受整数字面量，失败返回 null | `pyInt(v)` |
| `f"{x:.1f}"` | 按精确值四舍六入五成双 | `pyFixed(x, 1)` |
| `if v:` | Python 真值 | `pyTruthy(v)` |
| `s.isdigit()` | Unicode 十进制数字 | `pyIsDigit(s)` |
| `repr(v)`、`type(v).__name__` | f-string 把响应片段嵌进日志 | `pyRepr(v)`、`pyTypeName(v)`（`src/domain/pyRepr.ts`） |
| `bool({})` / `bool(new Map())` | 空字典 / 空集合为假 | `pyTruthy(v)` 对空普通对象、Map、Set 返回 false |
| `d.get(k, default)` | d 不是字典时抛 AttributeError | `pyGet(d, k, default)`（`src/domain/pyObject.ts`） |
| `isinstance(v, int)` | bool 也是 int | `pyIsInt(v)` / `pyIntValue(v)` |

`pyFixed` / `pyInt` / `pyRepr` 的行为已对照真实 Python 的输出逐位验证（`tests/domain/*.golden.json`）。
对上游的 dict 调 `.get()` 时一律走 `pyGet`：Python 在形态不对时会抛错并进入重试 / 降级分支，JS 直接取属性只会得到 `undefined`，流程会悄悄走错。
其它需要注意的差异：`Math.round` 与 Python `round` 不同；JS 对象会把整数样式的键按数值排序（需要保序时用 `Map` 或数组）；
`0.1 + 0.2 !== 0.3`；`new Date()` 的小时数是宿主本地时间（这正是我们要的）。

## 测试

- Vitest。**原插件的每个 Python 测试都要有一条对应的 TS 测试**，断言值逐条照搬，测试名保留原名（写成 `it('... (ported from test_xxx.py)')` 的描述即可）。
- 不访问真实网络：HTTP 用注入的 `HttpTransport` 假实现，或在本机起临时 HTTP 服务。
- 时间用注入的 `Clock` 或 `vi.useFakeTimers()`，测试之间不残留定时器。
- 测试文件放在 `tests/<层>/<模块>.test.ts`，目录结构镜像 `src/`。
- 共享替身在 `tests/helpers/harness.ts`：按脚本返回的 `createScriptedTransport`、不等待的 `createFakeClock`、把日志收进数组的 `createCapturingLogger`。
- 只移植与 AstrBot 宿主无关的测试。以下不移植：`test_modular_structure`、`test_web_*`、`test_active_profile`、
  `test_qqofficial_*`、`test_transitions`（死代码）、旧数据格式迁移类用例。

## 本地命令

在工作区根目录执行（便携版 Node 24 在 `.tools/node24`，与远程实例的 Node 大版本对齐）：

```bash
export PATH="$PWD/.tools/node24:$PATH"
npx tsc -p tsconfig.json      # 类型检查（含测试）
npx vitest run                # 全部测试
npm run build                 # 产出 lib/
```

`reference/` 是不可信的只读副本：**不要在其中运行任何解释器或构建工具**，脚本一律放在 `scripts/` 并通过路径传参。

## 有意偏离原插件的地方

每处偏离都要在代码注释里写明“与原实现的差别”。已确定的偏离：

- 日志脱敏额外覆盖 `api-key=` 写法（原正则只认下划线）。
- 状态文案把 gameid 的 ""、"0"、0、null 统一视为“没有在游戏”（原格式化函数按 Python 真值判断，"0" 会被当成在游戏）。
- 成就图标下载不再单独读取系统环境代理，统一走插件的代理配置。
- 成就首查移出会话锁；`achievement_monitor.py` 的裸 `print` 改走脱敏日志。
- 运行时不再自动安装 SOCKS 依赖；JSON 文件的非原子写改为数据库。
- 持久化加载失败时取消插件启动，并禁止后续全表写入；原实现按空数据继续可能在卸载时清空数据库。
- 用户绑定键统一为 `platform:userId`，仅备注绑定使用 `__remark:<steamid>`；避免跨平台同 ID 串绑定。
- Steam 客户端（`src/infrastructure/steam/`）：每次请求不再新建 HTTP 客户端，统一走注入的 `HttpTransport`；新增可选的 `AbortSignal`，中止时一律以 `AbortError` 拒绝且不再重试。
  `get_game_cover_url` 的文件名只接受纯数字 appid，写文件改为先写临时文件再改名。
- `get_chinese_game_name` / `get_game_names` 把 `"0"` 也视为没有 gameid（同上一条状态文案的约定）。
- ITAD / Steam 商店客户端不再有 httpx 连接池的 initialize / close 生命周期：所有请求走注入的 `HttpTransport`。
  ITAD 原实现把 `timeout=None` 显式传给 httpx（实际上关闭超时），这里改为默认 20 秒；Steam 商店搜索 15 秒。
- ITAD 的 Steam 商店搜索、搜索页、英文标题请求原先写死 `https://store.steampowered.com`，现在统一用可配置的
  `storeBaseUrl`（默认仍是官方地址）。
- 插件内部的通知负载改用 camelCase（`startAt` / `quitTime` / `onlineMinutes` / `avatarUrl` 等）；
  Steam、ITAD 接口原始字段与 `SearchState.used_fallback` 保留原样。
- JS 无法像 `asyncio.Task.cancel()` 那样取消一个正在执行的 promise。原通知测试里“发送途中被取消”的两条用例，
  改为等价场景：flush 处理某组到一半时抛异常，尚未发出的通知必须全部回队，已成功发送的批次不得恢复。

## 不移植的死代码

除计划里列出的以外，移植时还发现：

- `SteamClientMixin.get_game_names_batch`：v4.13.3 的 `src/` 里没有任何调用方（只在测试里被 mock）。
- `get_game_cover_url` 读取 `_game_cover_cache` 的分支：这个属性在代码里从未赋值，`hasattr` 恒为假。
- `domain/price/models.py`（Money）按计划不移植；金额转换统一用 `domain/price/price.ts` 的纯函数。
- 旧数据格式迁移用例（playing_sessions.json 首次迁移 pending_quit / start_play_times）不移植：首版全新开始。
- `test_price_search_failure.py` 中两条 `PriceQueryService` 用例留到价格查询服务移植时一并覆盖。
