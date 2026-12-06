/**
 * Steam 客户端的结构化错误。
 *
 * 继承 Error 的子类在这里都显式设置 name，保证 formatError() 与日志里显示的是具体类型。
 * 对应原插件 src/infrastructure/clients/steam.py 里的同名异常；默认文案与原实现逐字一致。
 */

/** Steam Web API 请求失败（重试耗尽、协议异常等）。 */
export class SteamClientError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SteamClientError'
  }
}

/** 游戏库接口返回 HTTP 429。不重试，由调用方统一退避。 */
export class OwnedGamesRateLimited extends SteamClientError {
  constructor(message = 'Steam 游戏库接口请求受限（HTTP 429）') {
    super(message)
    this.name = 'OwnedGamesRateLimited'
  }
}

/** 玩家的「游戏详情」隐私设置不可见。不得当作空库处理。 */
export class OwnedGamesInvisible extends SteamClientError {
  constructor(message = 'Steam 游戏库不可见（请检查该账号「游戏详情」隐私设置）') {
    super(message)
    this.name = 'OwnedGamesInvisible'
  }
}
