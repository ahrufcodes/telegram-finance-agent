import { tripOn } from "./settings";
import { formatMoney } from "./format";
import { parseExpenseText } from "./parse";
import { withoutInvoice, receiptDetails } from "./receipt-currency";
import { receiptHash } from "./receipts";
import { downloadTelegramFile } from "./telegram";
import type { PendingSession, ParseResult, Trip } from "./types";
import { readExpenseFromImage } from "./vision";

// A review is deliberately read-only. Bind its one-tap approval to this
// exact preview. A subsequent review, answer, or expiry invalidates it.
export async function reviewReceipt(env: Env, pending: PendingSession): Promise<PendingSession> {
  if (!pending.receiptFileId || (!pending.receiptId && !pending.retryRead)) throw Error("Missing original photo");
  const file = await downloadTelegramFile(env.TELEGRAM_BOT_TOKEN, pending.receiptFileId);
  const hash = receiptHash(file.bytes);
  if (pending.receiptId && hash !== pending.receiptId) throw Error("Original photo changed");
  const caption = pending.receiptDetails?.caption ?? "";
  const extraction = await readExpenseFromImage(env, file, caption, true);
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
    expiresAt: Date.now() + 30 * 60_000,
  };
  if (details.partial) {
    const question = "This is part of a longer receipt. Use /combine with the currency code for one preview.";
    return { ...refreshed, question, draft: { intent: "ask", ask: question, items: [], edit: null, people: [] } };
  }
  const draft = await parseExpenseText(
    env.OPENAI_API_KEY,
    input,
    {},
    {
      receipt: true,
      receiptDetails: details,
      priorReceipt: pending.draft.receiptResolution,
    },
  );
  if (draft.intent === "ask" && draft.ask) {
    return { ...refreshed, draft, question: "I rechecked the photo. " + draft.ask };
  }
  return receiptPreview(refreshed, draft, "I rechecked the photo. ");
}

export function receiptPreview(pending: PendingSession, draft: ParseResult, intro = "Receipt preview · "): PendingSession {
  const currency = draft.items[0]?.currency;
  if (draft.intent !== "log" || !currency) throw Error("No reliable reading");
  const total = draft.items.reduce((sum, item) => sum + item.amount, 0);
  const lines = draft.items.map((item) => "• " + item.description + " — " + formatMoney(item.amount, currency));
  const question = [
    intro + formatMoney(total, currency) + " · " + draft.items[0]!.expense_date,
    ...lines,
    ...(draft.incompleteLines ? ["A free item may be missing. Please check the lines."] : []),
    draft.unverifiedBreakdown
      ? "The items didn’t add up to the printed total. Nothing saved yet. Tap Save to record just the total."
      : "Nothing saved yet. Tap Save if this looks right.",
  ].join("\n");
  return { ...pending, draft, question, approval: crypto.randomUUID().slice(0, 16) };
}

// An active trip can offer a shortcut. Only a tap authorizes this code on
// an unmarked receipt. A new reading or a changed itinerary invalidates it.
export function currencyOffer(pending: PendingSession | undefined, trips: Trip[]) {
  if (!pending?.receiptMessageId || pending.expiresAt <= Date.now() || pending.approval ||
      pending.retryRead || pending.secondPhoto || pending.receiptDetails?.partial ||
      pending.receiptDetails?.printed !== "NOT_PRINTED" || !pending.draft.awaitingCurrencyOnly ||
      pending.draft.previewOnly) return;
  const codes = new Set(pending.draft.items.map(item =>
    item.expense_date && tripOn(trips, item.expense_date)?.currency));
  const code = [...codes][0];
  if (!code || codes.size !== 1) return;
  return {text:"Use " + code, callback_data:["photo-code", pending.receiptMessageId, pending.expiresAt, code].join(":")};
}
