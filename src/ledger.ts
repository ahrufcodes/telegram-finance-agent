import { checkInContext } from "./digests";
import { deliverReminders } from "./reminders";
import { DurableObject } from "cloudflare:workers";
import { handleMessage } from "./bot";
import { sendMessage, type TelegramUpdate } from "./telegram";
import { UpdateProcessor } from "./update-processor";

/** All bot writes to a spreadsheet share one coordinator, including retries. */
export class ExpenseLedger extends DurableObject<Env> {
  private processor = new UpdateProcessor(this.ctx.storage);

  async checkInContext() {
    return this.processor.enqueue(() => checkInContext(this.ctx.storage));
  }

  async alarm() {
    await this.processor.enqueue(() => deliverReminders(this.env, this.ctx.storage));
  }

  async process(update: TelegramUpdate): Promise<void> {
    const message = update.message;
    if (!message?.from || String(message.from.id) !== this.env.TELEGRAM_ALLOWED_USER_ID) return;
    const outcome = await this.processor.run(update.update_id, async () => {
      const mutation = { started: false };
      try {
        await handleMessage(this.env, message, this.ctx.storage, mutation);
      } catch (error) {
        console.error("message processing failed", { updateId: update.update_id, error: error instanceof Error ? error.message : "Unknown error" });
        const reply = mutation.started
          ? "I couldn't finish confirming that request. It may already be saved. Check the relevant report or ask me to list the entry before sending it again."
          : "I couldn't finish that request. No expense was changed. Please try again.";
        await sendMessage(this.env.TELEGRAM_BOT_TOKEN, message.chat.id, reply);
      }
    });
    if (outcome === "uncertain") {
      const key = `interrupted-notice:${update.update_id}`;
      if (!await this.ctx.storage.get(key)) {
        await this.ctx.storage.put(key, true);
        await sendMessage(this.env.TELEGRAM_BOT_TOKEN, message.chat.id,
          "An earlier attempt was interrupted. I haven't replayed it because it may already have changed the sheet. Please check the saved entries.");
      }
    }
  }
}
