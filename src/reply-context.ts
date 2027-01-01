import type { ConversationStorage } from "./session";

// Keep only Telegram message IDs and immutable entry IDs. A row number can be
// reused after undo or move when the sheet is sorted. Never store quoted text.
type Link = { messages: number[]; entries: string[]; expires: number };
const key = "recent-expense-replies";
async function links(store: ConversationStorage) {
  return ((await store.get<Link[]>(key)) ?? []).filter((link) => link.expires > Date.now());
}

export async function rememberReply(store: ConversationStorage, messages: number[], entries: string[]) {
  if (!messages.length || !entries.length || entries.length > 100) return;
  try {
    const recent = await links(store);
    recent.push({ messages: [...new Set(messages)], entries, expires: Date.now() + 7 * 86400000 });
    await store.put(key, recent.slice(-40));
  } catch {
    // A failed context update must never trigger a second append.
    console.warn("Could not retain Telegram reply context");
  }
}

export async function repliedEntries(store: ConversationStorage, messageId?: number) {
  if (!messageId) return;
  return (await links(store)).reverse().find((link) => link.messages.includes(messageId))?.entries;
}
