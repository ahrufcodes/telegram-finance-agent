import { formatMoney } from "./format";
import { parseExpenseText } from "./parse";
import { receiptDetails, withoutInvoice } from "./receipt-currency";
import { downloadTelegramFile } from "./telegram";
import { receiptHash } from "./receipts";
import { readExpenseFromImage } from "./vision";
import type { BatchDraft } from "./photo-batches";
import type { Currency } from "./types";

// Two open photos can show the beginning and end of the same paper bill.
// This only offers a review. It never combines or saves a purchase by itself.
export function possibleSections(open: BatchDraft[]) {
  if (open.length !== 2) return false;
  const [a, b] = open.map((d) => d.pending);
  const left = a!.receiptDetails,
    right = b!.receiptDetails;
  if (!left || !right || (left.invoiceDigest && right.invoiceDigest && left.invoiceDigest !== right.invoiceDigest))
    return false;
  if (left.paidTotal && right.paidTotal && left.paidTotal !== right.paidTotal) return false;
  if (left.partial || right.partial) return true;
  if (left.paidTotal && right.paidTotal) return false;
  // Look for overlapping item rows across crops, excluding template fields.
  const rows = (draft: typeof a) =>
    new Set(
      [
        ...draft!.draft.items.map((i) => i.description + " " + i.amount),
        ...draft!.priorText
          .split("\n")
          .filter((line) => !line.includes(":") && /\p{N}/u.test(line) && /\p{L}/u.test(line)),
      ]
        .map((line) =>
          line
            .normalize("NFKC")
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]+/gu, " ")
            .trim(),
        )
        .filter(Boolean),
    );
  const first = rows(a),
    second = rows(b);
  const overlap = [...first].filter((line) => second.has(line)).length;
  return (
    overlap >= 2 ||
    (!!left.paidTotal !== !!right.paidTotal && (overlap > 0 || !a!.draft.items.length || !b!.draft.items.length))
  );
}

// Reconcile the two independent extractions. Use one independently observed
// final charge as the constraint, then require approval of the exact preview.
export async function combineDrafts(env: Env, open: BatchDraft[], currency: Currency): Promise<BatchDraft> {
  const [first, second] = open;
  if (!first || !second || open.length !== 2) throw Error("Expected a pair");
  // Reuse successful extractions. Recover missing sections from the same
  // Telegram file IDs and check any hashes already established on first read.
  let a = first.pending,
    b = second.pending;
  const missing = (part: typeof a) => !part.priorText || !part.receiptId;
  const needsTotal = !a.receiptDetails?.paidTotal && !b.receiptDetails?.paidTotal;
  if (missing(a) || missing(b) || needsTotal) {
    const recoverMissing = missing(a) || missing(b);
    const reread = async (part: typeof a) => {
      if (recoverMissing && !missing(part)) return part;
      if (!part.receiptFileId) throw Error("Missing photo");
      const file = await downloadTelegramFile(env.TELEGRAM_BOT_TOKEN, part.receiptFileId);
      const hash = receiptHash(file.bytes);
      if (part.receiptId && hash !== part.receiptId) throw Error("Changed photo");
      const caption = part.receiptDetails?.caption ?? "";
      const text = await readExpenseFromImage(env.COHERE_API_KEY, file, caption, true);
      return {
        ...part,
        receiptId: hash,
        receiptDetails: receiptDetails(text, caption),
        priorText: withoutInvoice(text) + "\nUser caption: " + caption,
      };
    };
    [a, b] = await Promise.all([reread(a), reread(b)]);
  }
  const x = a.receiptDetails,
    y = b.receiptDetails;
  if (
    !x ||
    !y ||
    !a.receiptId ||
    !b.receiptId ||
    !a.receiptFileId ||
    !b.receiptFileId ||
    a.receiptId === b.receiptId ||
    (x.invoiceDigest && y.invoiceDigest && x.invoiceDigest !== y.invoiceDigest) ||
    (x.paidTotal && y.paidTotal && x.paidTotal !== y.paidTotal)
  )
    throw Error("Conflicting receipts");
  const paidTotal = x.paidTotal ?? y.paidTotal;
  if (!paidTotal) throw Error("Missing final charge");
  const details = {
    ...x,
    merchant: x.merchant ?? y.merchant,
    invoiceDigest: x.invoiceDigest ?? y.invoiceDigest,
    paidTotal,
    partial: false,
    caption: currency,
  };
  const input = [
    "Receipt extraction from two sections of one bill.",
    "Section A",
    withoutInvoice(a.priorText),
    "Section B",
    withoutInvoice(b.priorText),
    "Confirmed currency: " + currency,
    "Verified paid total: " + paidTotal,
  ].join("\n");
  const draft = await parseExpenseText(
    env.COHERE_API_KEY,
    input,
    {},
    {
      receipt: true,
      combined: true,
      receiptDetails: details,
      priorReceipt: { currency },
      model: env.COHERE_CHAT_MODEL,
    },
  );
  if (
    draft.intent !== "log" ||
    !draft.items.length ||
    !draft.items.every((i) => i.currency === currency && i.expense_date) ||
    new Set(draft.items.map((i) => i.expense_date)).size !== 1
  )
    throw Error("Unverified reading");
  if (draft.items.some((i) => i.split) && !a.draft.items.some((i) => i.split) && !b.draft.items.some((i) => i.split))
    throw Error("Unexpected split");
  const lines = draft.items.map(
    (i) => "• " + i.description + " — " + formatMoney(i.split?.total ?? i.amount, currency),
  );
  const question = [
    "One receipt · " + formatMoney(paidTotal, currency) + " · " + draft.items[0]!.expense_date,
    ...lines,
    "Nothing saved yet. Check the items and total before saving.",
  ].join("\n");
  return {
    ...first,
    label: details.merchant || "Combined receipt",
    pending: {
      ...a,
      draft,
      question,
      receiptDetails: details,
      priorText: input,
      saveAgain: false,
      retryRead: undefined,
      secondPhoto: { fileId: b.receiptFileId, hash: b.receiptId },
      approval: crypto.randomUUID().slice(0, 16),
      expiresAt: Math.min(a.expiresAt, b.expiresAt),
    },
  };
}
