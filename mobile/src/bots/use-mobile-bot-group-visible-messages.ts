import { useMemo } from 'react'
import type { BotGroupMessage } from '../../../src/shared/bots/bot-group-schema'
import { botGroupRoomOrder } from '../../../src/shared/bots/bot-group-room-order'
import {
  visibleBotGroupMessages,
  type BotGroupSessionTurnSource
} from '../../../src/shared/bots/bot-group-visible-turns'

/** The room's posts in order, without steered duplicates or quiet empty mail turns. */
export function useMobileBotGroupVisibleMessages(
  messages: readonly BotGroupMessage[] | undefined,
  sessions: ReadonlyMap<string, BotGroupSessionTurnSource>
): BotGroupMessage[] {
  return useMemo(
    () => visibleBotGroupMessages(botGroupRoomOrder(messages ?? []), sessions),
    [messages, sessions]
  )
}
