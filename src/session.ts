import { asksForPaymentMethod } from "./chitchat";
import type { Conversation } from "./types";

/** Durable Object storage; unlike KV, follow-up reads are strongly consistent. */
export interface ConversationStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
  setAlarm(time: number): Promise<void>;
  deleteAlarm(): Promise<void>;
  delete(key: string): Promise<boolean>;
}
const MAX_HISTORY = 20;
const SESSION_MS = 24 * 60 * 60 * 1000;

// Some Telegram callbacks have no user text. The model API rejects the entire
// request for a single blank message. Keep complete exchanges only, including
// when loading conversations saved by older versions.
export function completeTurns(history: Conversation["history"]): Conversation["history"] {
  const result: Conversation["history"] = [];
  for (let i = 0; i + 1 < history.length; i++) {
    const user = history[i], answer = history[i + 1];
    if (user?.role !== "user" || answer?.role !== "assistant") continue;
    if (user.content?.trim() && answer.content?.trim()) result.push(user, answer);
  }
  return result.slice(-MAX_HISTORY);
}

export async function getConversation(storage: ConversationStorage, key: string): Promise<Conversation> {
  const value = await storage.get<Conversation>(`conversation:${key}`);
  if (!value || Date.now() - value.updatedAt > SESSION_MS) {
    return { history: [], updatedAt: Date.now() };
  }
  if (value.pending && value.pending.expiresAt < Date.now()) {
    // Old clarification fragments must not become live drafts again through history.
    return { history: [], lastQuery: value.lastQuery, updatedAt: Date.now() };
  }
  return { ...value, history: completeTurns(value.history) };
}

export async function saveTurn(
  storage: ConversationStorage, key: string, conversation: Conversation, input: string, reply: string,
): Promise<void> {
  conversation.history = completeTurns([...conversation.history,
    { role: "user", content: input.slice(0, 12000) },
    { role: "assistant", content: reply.slice(0, 4000) },
  ]);
  conversation.updatedAt = Date.now();
  await storage.put(`conversation:${key}`, conversation);
}

/** Retire old optional prompts without writing their drafts as new purchases. */
export function clearPaymentPrompts(conversation: Conversation, input: string) {
  const { pending, history } = conversation;
  if (pending && (pending.kind === "edit" || pending.kind === "query")) return;
  if (pending && /\b(?:currency|amount|how much|what date)\b/i.test(pending.question)) return;
  if (pending && asksForPaymentMethod(pending.question)) {
    // A direct answer still belongs to the original draft (and its receipt).
    if (/^(?:i (?:paid|used) |it was |paid |by |with |in |via |my |a )*(?:cash|card|momo|mobile money|(?:bank )?transfer|(?:credit|debit) card)[.! ]*$/i.test(input)) return;
    delete conversation.pending;
  }
  conversation.history = history.filter((turn, index) => {
    const response = turn.role === "user" ? history[index + 1] : turn;
    return response?.role !== "assistant" || !asksForPaymentMethod(response.content);
  });
}
