import { formatMoney } from "./format";
import { parseExpenseText } from "./parse";
import { withoutInvoice, receiptDetails } from "./receipt-currency";
import { receiptHash } from "./receipts";
import { downloadTelegramFile } from "./telegram";
import type { PendingSession } from "./types";
import { readExpenseFromImage } from "./vision";

// A review is deliberately read-only. Bind its one-tap approval to this
// exact preview. A subsequent review, answer, or expiry invalidates it.
export async function reviewReceipt(env: Env, pending: PendingSession): Promise<PendingSession> {
  if (!pending.receiptFileId || (!pending.receiptId && !pending.retryRead)) throw Error("Missing original photo");
  const file = await downloadTelegramFile(env.TELEGRAM_BOT_TOKEN, pending.receiptFileId);
  const hash = receiptHash(file.bytes);
  if (pending.receiptId && hash !== pending.receiptId) throw Error("Original photo changed");
  const caption = pending.receiptDetails?.caption ?? "";
  const extraction = await readExpenseFromImage(env.COHERE_API_KEY, file, caption, true);
  const details = receiptDetails(extraction, caption);
  const input =
    "Receipt extraction (may contain errors):\n" +
    withoutInvoice(extraction) +
    "\nUser caption: " +
    (caption || "(none)");
  const refreshed = {
    ...pending,
    retryRead: undefined,
    receiptId: hash,
    receiptDetails: details,
    priorText: input,
    approval: undefined,
  };
  if (details.partial) {
    const question = "This is part of a longer receipt. Use /combine with the currency code for one preview.";
    return { ...refreshed, question, draft: { intent: "ask", ask: question, items: [], edit: null, people: [] } };
  }
  const draft = await parseExpenseText(
    env.COHERE_API_KEY,
    input,
    {},
    {
      receipt: true,
      receiptDetails: details,
      model: env.COHERE_CHAT_MODEL,
      priorReceipt: pending.draft.receiptResolution,
    },
  );
  if (draft.intent === "ask" && draft.ask) {
    return { ...refreshed, draft, question: "I rechecked the photo. " + draft.ask };
  }
  const currency = draft.items[0]?.currency;
  if (draft.intent !== "log" || !currency) throw Error("No reliable reading");
  const total = draft.items.reduce((sum, item) => sum + item.amount, 0);
  const lines = draft.items.map((item) => "• " + item.description + " — " + formatMoney(item.amount, currency));
  const question = [
    "I rechecked the photo. " + formatMoney(total, currency) + " · " + draft.items[0]!.expense_date,
    ...lines,
    "Nothing saved yet. Tap Save if this looks right.",
  ].join("\n");
  return { ...refreshed, draft, question, approval: crypto.randomUUID().slice(0, 16) };
}
