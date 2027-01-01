import { fetchRead } from "./read-retry";
type TelegramUser = {
  id: number;
  first_name?: string;
};

type TelegramChat = {
  type?: string;
  id: number;
};

type TelegramVoice = {
  file_id: string;
  mime_type?: string;
};

type TelegramPhotoSize = {
  file_id: string;
  width: number;
  height: number;
  file_size?: number;
};

type TelegramDocument = {
  file_id: string;
  file_name?: string;
  mime_type?: string;
};

type TelegramMessage = {
  message_id: number;
  media_group_id?: string;
  reply_to_message?: { message_id: number };
  action?: string;
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
  caption?: string;
  voice?: TelegramVoice;
  audio?: TelegramVoice;
  photo?: TelegramPhotoSize[];
  document?: TelegramDocument;
};

export type TelegramUpdate = {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: { id: string; from: TelegramUser; message?: TelegramMessage; data?: string };
};

type GetFileResponse = {
  ok: boolean;
  result?: { file_path?: string };
  description?: string;
};

type TelegramApiResponse = {
  ok: boolean;
  result?: { message_id?: number };
  description?: string;
};

export const BOT_COMMANDS = [
  { command: "start", description: "How to talk to the bot" },
  { command: "banter", description: "Toggle occasional AI-written asides with on or off" },
  { command: "recheck", description: "Read an open receipt again before saving" },
  { command: "pending", description: "Check queued photos and finish or skip individual receipts" },
  { command: "today", description: "Today's spend totals" },
  { command: "trip", description: "Travel dates, trip name and default currency" },
  { command: "budget", description: "Check or set a daily budget" },
  { command: "month", description: "Monthly spending by category" },
  { command: "wallets", description: "Balances and changes by wallet" },
  { command: "income", description: "Income totals and recent deposits" },
  { command: "debts", description: "What you owe and who owes you" },
  { command: "goals", description: "Savings targets and progress" },
  { command: "subscriptions", description: "Upcoming renewals" },
  { command: "reminders", description: "Your scheduled reminders" },
  { command: "chart", description: "Monthly spending chart" },
  { command: "insights", description: "What changed in your spending" },
  { command: "undo_money", description: "Reverse the last wallet, loan, income or savings entry" },
  { command: "digest", description: "Today + week check-in now" },
  { command: "undo", description: "Remove the last logged expense" },
  { command: "cancel", description: "Cancel an unfinished request" },
] as const;

const telegramPost = async (token: string, method: string, body: unknown): Promise<void> => {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(method === "sendChatAction" ? 3000 : 15000),
  });
  const json = (await response.json()) as TelegramApiResponse;
  if (!response.ok || !json.ok) {
    throw new Error(json.description ?? `${method} failed (${response.status})`);
  }
};

export const registerBotMenu = async (token: string, webhook?: { url: string; secret: string }): Promise<void> => {
  await telegramPost(token, "setMyCommands", { commands: BOT_COMMANDS });
  await telegramPost(token, "setChatMenuButton", { menu_button: { type: "commands" } });
  if (!webhook) return;
  // A previous message-only webhook would silently discard all button presses.
  const response = await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`);
  const { result } = await response.json<{ result?: {
    url: string; allowed_updates?: string[]; max_connections?: number; has_custom_certificate?: boolean;
  } }>();
  if (!response.ok || !result) throw Error("Could not check the Telegram webhook");
  if (result.allowed_updates?.length && !result.allowed_updates.includes("callback_query")) {
    if (result.url !== webhook.url || !result.url.startsWith("https://") || result.has_custom_certificate) {
      throw Error("Cannot automatically enable webhooks for buttons");
    }
    await telegramPost(token, "setWebhook", {
      url: result.url, secret_token: webhook.secret, max_connections: result.max_connections ?? 1,
      allowed_updates: [...result.allowed_updates, "callback_query"], drop_pending_updates: false,
    });
  }
};

export type Buttons = { text: string; callback_data: string }[][];

export const acknowledge = (token: string, id: string) =>
  telegramPost(token, "answerCallbackQuery", { callback_query_id: id });

export async function sendPhoto(token: string, chatId: number, png: Uint8Array) {
  const data = new FormData();
  data.set("chat_id", String(chatId));
  data.set("photo", new Blob([new Uint8Array(png)], { type: "image/png" }), "spending.png");
  const response = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
    method: "POST", body: data, signal: AbortSignal.timeout(15000),
  });
  if (!response.ok || !(await response.json<TelegramApiResponse>()).ok) throw Error("Chart upload failed");
}

export const sendMessage = async (
  token: string,
  chatId: number,
  text: string,
  options?: { throwOnError?: boolean; buttons?: Buttons; bold?: string[]; sentIds?: number[] },
): Promise<boolean> => {
  // Split long lists rather than silently losing a confirmation at Telegram's limit.
  const chunks = splitMessage(text);
  for (const [index, chunk] of chunks.entries()) {
    // Telegram offsets and JS string indices both use UTF-16. Keep user input as
    // literal text, including angle brackets and Markdown in merchant names.
    const entities: { type: "bold"; offset: number; length: number }[] = [];
    for (const fragment of options?.bold ?? []) {
      const offset = chunk.indexOf(fragment);
      if (!fragment || offset < 0 || entities.some(e => offset < e.offset + e.length && e.offset < offset + fragment.length)) continue;
      entities.push({ type: "bold", offset, length: fragment.length });
    }
    entities.sort((a, b) => a.offset - b.offset);
    const reply_markup = options?.buttons && index === chunks.length - 1 ? { inline_keyboard: options.buttons } : undefined;
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: chunk, reply_markup, entities: entities.length ? entities : undefined, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15000),
    });
    const result = await response.json() as TelegramApiResponse;
    if (!response.ok || !result.ok) {
      console.error("telegram sendMessage failed", response.status);
      if (options?.throwOnError) throw new Error(`Telegram confirmation failed (${response.status})`);
      return false;
    }
    if (result.result?.message_id) options?.sentIds?.push(result.result.message_id);
  }
  return true;
};

/** Shows "typing…" in the chat while the bot works. */
export const sendChatAction = async (
  token: string,
  chatId: number,
  action:
    | "typing"
    | "upload_photo"
    | "record_voice"
    | "upload_document" = "typing",
): Promise<void> => {
  try {
    await telegramPost(token, "sendChatAction", { chat_id: chatId, action });
  } catch (error) {
    console.warn("Telegram chat action unavailable");
  }
};

/** Status line + typing indicator so the user always sees progress. */
export const sendStatus = async (
  token: string,
  chatId: number,
  text: string,
  action: "typing" | "upload_photo" | "record_voice" = "typing",
): Promise<void> => {
  await sendChatAction(token, chatId, action);
  await sendMessage(token, chatId, text);
};

export const downloadTelegramFile = async (
  token: string,
  fileId: string,
): Promise<{ bytes: ArrayBuffer; filename: string; mime: string }> => {
  const fileRes = await fetchRead(
    `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`,
    {}, 15000,
  );
  const fileJson = (await fileRes.json()) as GetFileResponse;
  const filePath = fileJson.result?.file_path;
  if (!fileRes.ok || !filePath) {
    throw new Error(fileJson.description ?? "Could not get Telegram file path");
  }

  const downloadRes = await fetchRead(`https://api.telegram.org/file/bot${token}/${filePath}`, {}, 20000);
  if (!downloadRes.ok) {
    throw new Error(`Telegram file download failed (${downloadRes.status})`);
  }

  const bytes = await downloadRes.arrayBuffer();
  const original = filePath.split("/").at(-1) ?? "file.bin";
  const filename = original.replace(/\.oga$/i, ".ogg").replace(/\.opus$/i, ".ogg");
  const lower = filename.toLowerCase();
  let mime = "application/octet-stream";
  if (lower.endsWith(".ogg") || original.endsWith(".oga")) mime = "audio/ogg";
  else if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) mime = "image/jpeg";
  else if (lower.endsWith(".png")) mime = "image/png";
  else if (lower.endsWith(".webp")) mime = "image/webp";
  else if (lower.endsWith(".gif")) mime = "image/gif";
  return { bytes, filename, mime };
};

/** @deprecated prefer downloadTelegramFile */
export const downloadVoice = downloadTelegramFile;

/** Prefer a sharp but not huge photo (Telegram sends ascending sizes). */
export const pickBestPhotoFileId = (photos: TelegramPhotoSize[]): string | null => {
  if (photos.length === 0) {
    return null;
  }
  const sorted = [...photos].sort(
    (a, b) => (a.file_size ?? a.width * a.height) - (b.file_size ?? b.width * b.height),
  );
  const underCap = [...sorted].reverse().find((photo) => (photo.file_size ?? 0) <= 1_400_000);
  return (underCap ?? sorted.at(-1))?.file_id ?? null;
};

export const getMessageImageFileId = (
  message: TelegramMessage,
): { fileId: string; kind: "photo" | "document" } | null => {
  if (message.photo && message.photo.length > 0) {
    const fileId = pickBestPhotoFileId(message.photo);
    if (fileId) {
      return { fileId, kind: "photo" };
    }
  }
  const doc = message.document;
  if (doc?.mime_type?.startsWith("image/")) {
    return { fileId: doc.file_id, kind: "document" };
  }
  return null;
};


export function splitMessage(text: string, limit = 3900): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let end = rest.lastIndexOf("\n", limit);
    if (end < limit / 2) end = limit;
    // Do not split a surrogate pair (emoji) in half.
    const code = rest.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
    chunks.push(rest.slice(0, end));
    rest = rest.slice(end).replace(/^\n/, "");
  }
  if (rest) chunks.push(rest);
  return chunks;
}
