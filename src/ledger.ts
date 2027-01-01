import { withCalendar } from "./calendar";
import { getPreferences } from "./settings";
import { checkInContext } from "./digests";
import { deliverReminders } from "./reminders";
import { DurableObject } from "cloudflare:workers";
import { photoFailureStatus } from "./photo-recovery";
import { SheetsError } from "./sheets-error";
import { handleMessage } from "./bot";
import { armPhotoAlarm, enqueuePhoto, processNextPhoto, queueDraftReply, type PhotoRun } from "./photo-batches";
import { transcribeVoice } from "./transcribe";
import {
  downloadTelegramFile,
  getMessageImageFileId,
  sendChatAction,
  sendMessage,
  type TelegramUpdate,
} from "./telegram";
import { UpdateProcessor } from "./update-processor";

/** All bot writes to a spreadsheet share one coordinator, including retries. */
export class ExpenseLedger extends DurableObject<Env> {
  private processor = new UpdateProcessor(this.ctx.storage);

  private async local<T>(work: () => Promise<T>) {
    const prefs = await getPreferences(this.ctx.storage);
    return withCalendar(prefs.trips, work);
  }

  async checkInContext() {
    return this.processor.enqueue(() => checkInContext(this.ctx.storage));
  }

  async alarm() {
    await this.processor.enqueue(async () => {
      const store = this.ctx.storage;
      await deliverReminders(this.env, store);
      try {
        await this.local(() => processNextPhoto(this.env, store, (message, run) => this.handle(message, run)));
      } finally {
        await armPhotoAlarm(store);
      }
    });
  }

  async process(update: TelegramUpdate): Promise<void> {
    const message = update.message;
    if (
      !message?.from ||
      message.chat.id !== message.from.id ||
      (message.chat.type && message.chat.type !== "private") ||
      String(message.from.id) !== this.env.TELEGRAM_ALLOWED_USER_ID
    )
      return;
    const image = getMessageImageFileId(message);
    if (image) {
      return this.processor.enqueue(() => enqueuePhoto(this.ctx.storage, update.update_id, message, image.fileId));
    }
    const outcome = await this.processor.run(update.update_id, async () => {
      try {
        await this.local(() => this.handle(message, undefined, update.update_id));
      } finally {
        await armPhotoAlarm(this.ctx.storage);
      }
    });
    if (outcome === "uncertain") {
      const key = `interrupted-notice:${update.update_id}`;
      if (!(await this.ctx.storage.get(key))) {
        await this.ctx.storage.put(key, true);
        await sendMessage(
          this.env.TELEGRAM_BOT_TOKEN,
          message.chat.id,
          "An earlier attempt was interrupted. I haven't replayed it because it may already have changed the sheet. Please check the saved entries.",
        );
      }
    }
  }

  private async handle(message: NonNullable<TelegramUpdate["message"]>, run?: PhotoRun, updateId?: number) {
    const mutation = { started: false };
    try {
      const voice = message.voice ?? message.audio;
      if (voice) {
        await sendChatAction(this.env.TELEGRAM_BOT_TOKEN, message.chat.id, "record_voice");
        const file = await downloadTelegramFile(this.env.TELEGRAM_BOT_TOKEN, voice.file_id);
        const transcript = await transcribeVoice(this.env.OPENAI_API_KEY, file).catch(error => {
          console.warn("Voice transcription unavailable", { status: photoFailureStatus(error) });
          return "";
        });
        if (!transcript) {
          await sendMessage(this.env.TELEGRAM_BOT_TOKEN, message.chat.id,
            "I couldn’t transcribe that voice note. Please resend it or type it here.");
          return;
        }
        message = { ...message, text: [transcript, message.caption].filter(Boolean).join("\n") };
      }
      if (
        updateId !== undefined &&
        !(voice && message.text?.startsWith("/")) &&
        (await queueDraftReply(this.env, this.ctx.storage, updateId, message))
      )
        return;
      await handleMessage(this.env, message, this.ctx.storage, mutation, run);
    } catch (error) {
      const interpretation = error instanceof Error && error.message.startsWith("Expense interpretation ");
      const sheets = error instanceof SheetsError ? error : undefined;
      console.error("message processing failed", {
        messageId: message.message_id,
        stage: mutation.started ? "after mutation began" : "before write",
        ...(sheets?.details ?? {
          operation: run?.source?.stage ?? (interpretation ? "parser" : undefined), status: photoFailureStatus(error),
        }),
      });
      if (run) {
        if (sheets) run.result.sheetIssue = sheets.explanation;
        if (run.result.status !== "saved") run.result.status = mutation.started ? "uncertain" : "failed";
        return;
      }
      const fallback = mutation.started
        ? "I couldn't finish confirming that request. It may already be saved. Check the relevant report or ask me to list the entry before sending it again."
        : interpretation
          ? "I couldn’t interpret that message just now. Nothing changed. You can still check /today or /month."
          : "I couldn't finish that request. No expense was changed. Please try again.";
      await sendMessage(this.env.TELEGRAM_BOT_TOKEN, message.chat.id, sheets?.reply(mutation.started) ?? fallback);
    }
  }
}
