import { vi } from 'vitest'
import { OwnedGamesService, type OwnedGamesSettings } from '../../../src/application/ownedGames/ownedGamesService.js'
import type { NotificationItem } from '../../../src/application/state/notificationItem.js'
import { MonitorState } from '../../../src/application/state/monitorState.js'
import { InMemoryOwnedGamesStore } from '../../../src/infrastructure/ownedGames/ownedGamesStore.js'
import { createCapturingLogger } from '../../helpers/harness.js'
import type { Clock } from '../../../src/application/ports/clock.js'

export const OWNED_SID = '76561198000000001'
export const games = (...appids: number[]) => appids.map((appid) => ({ appid, playtime_forever: 0 }))

export function createOwnedGamesHarness(config: OwnedGamesSettings = {}, store = new InMemoryOwnedGamesStore(), state = new MonitorState(), seed = true) {
  if (seed) {
    state.groupSteamIds.set('111', [OWNED_SID])
    state.runningGroups.add('111')
  }
  const settings: OwnedGamesSettings = { enableOwnedGamesNotify: true, ownedGamesPollInterval: 1800, ...config }
  const fetchQueue: unknown[] = []
  const fetchCalls: { sid: string; includeAppinfo: boolean; includePlayedFreeGames: boolean }[] = []
  const sent: { groupId: string; notifications: NotificationItem[] }[] = []
  const sentNotifications = () => sent.flatMap((entry) => entry.notifications)
  let sendShouldFail = false
  let sendOverride: ((groupId: string, notifications: NotificationItem[]) => Promise<NotificationItem[]>) | null = null
  let now = 1700000000
  const clock: Clock = {
    nowSeconds: () => now,
    nowMs: () => now * 1000,
    monotonicMs: () => now * 1000,
    nowDate: () => new Date(now * 1000),
    sleep: vi.fn(async (_ms: number, _signal?: AbortSignal) => {}),
  }
  const { logger, lines } = createCapturingLogger()
  const service = new OwnedGamesService({
    state, settings: () => settings, clock, logger, store,
    steam: {
      async fetchOwnedGames(sid, includeAppinfo = false, includePlayedFreeGames = true) {
        fetchCalls.push({ sid, includeAppinfo, includePlayedFreeGames })
        if (!fetchQueue.length) throw new Error('fetch_owned_games 调用次数超出预期')
        const item = fetchQueue.shift()
        if (item instanceof Error) throw item
        return item as { appid: number; [key: string]: unknown }[]
      },
      getGameNames: async (gameid) => [`游戏${gameid}`, `Game${gameid}`],
    },
    async sendNotification(groupId, notifications) {
      if (sendOverride) return sendOverride(groupId, notifications)
      sent.push({ groupId, notifications: notifications.map((item) => ({ ...item })) })
      return sendShouldFail ? notifications.map((item) => ({ ...item, _target_session: null })) : []
    },
  })
  return {
    state, settings, service, store, clock, fetchQueue, fetchCalls, sent, sentNotifications, logger, lines,
    setSendShouldFail: (value: boolean) => { sendShouldFail = value },
    setSender: (sender: typeof sendOverride) => { sendOverride = sender },
    setNow: (value: number) => { now = value },
  }
}

export type OwnedGamesHarness = ReturnType<typeof createOwnedGamesHarness>
