import { TelegramAdapter } from "@chat-adapter/telegram"
import {
  Actions,
  type AdapterPostableMessage,
  Button,
  type CardElement,
  CardText,
  ConsoleLogger,
} from "chat"
import { ackActionId, ackLabel } from "./message.ts"

const logger = new ConsoleLogger("silent")

class TelegramDeliveryAdapter extends TelegramAdapter {
  protected override sendRegularMessage(
    ...args: Parameters<TelegramAdapter["sendRegularMessage"]>
  ) {
    // Keep the inline keyboard but send invariant text without Markdown parsing.
    const [thread, , plainText, , ...options] = args
    return super.sendRegularMessage(
      thread,
      plainText,
      plainText,
      "plain",
      ...options,
    )
  }
}

function telegramAlert(
  text: string,
  deliveryId?: string,
): AdapterPostableMessage {
  if (!deliveryId) return { raw: text }
  return {
    card: {
      type: "card",
      children: [
        CardText(text),
        Actions([
          Button({ id: ackActionId, label: ackLabel, value: deliveryId }),
        ]),
      ],
    } satisfies CardElement,
  }
}

export function sendTelegram(
  botToken: string,
  destination: string,
  text: string,
  deliveryId?: string,
) {
  const adapter = new TelegramDeliveryAdapter({
    botToken,
    longMessages: "truncate",
    logger,
  })
  return adapter.postChannelMessage(
    destination,
    telegramAlert(text, deliveryId),
  )
}
