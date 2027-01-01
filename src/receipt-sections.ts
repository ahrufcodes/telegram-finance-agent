import { todayLocal } from "./calendar";
import { formatMoney } from "./format";
import { parseExpenseText } from "./parse";
import { isIsoDate } from "./dates";
import { localDigits, receiptDetails, resolveReceiptCurrency, withoutInvoice } from "./receipt-currency";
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
  if (!left || !right) return false;
  if (left.partial || right.partial) return true;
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

// A joint pass is independent of the per-crop transcription. In particular,
// a subtotal or barcode read from a partial photo must not veto a visual match.
export type PairReading = {
  hashes: [string, string];
  details: ReturnType<typeof receiptDetails>;
  transcript: string;
  currency?: Currency;
};

function field(text: string, key: string) {
  const lines = text
    .replace(/\*\*/g, "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.toUpperCase().startsWith(key + ":"));
  return lines.length === 1 ? lines[0]!.slice(key.length + 1).trim() : "";
}

function paymentSupports(line: string, total: number) {
  // Compare the literal printed amount, including decimal comma formats.
  const localized = localDigits(line);
  const tokens = localized.match(/\d+(?:[.,]\d+)*/g) ?? [];
  if (tokens.length !== 1) return false;
  const raw = tokens[0]!;
  // A decimal separator is not a thousands separator. Never turn 0.25 into 25.
  if (/^\d+(?:[.,]\d+)?$/.test(raw) && Number(raw.replace(",", ".")) === total) return true;
  if (/^[1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?$/.test(raw)) return Number(raw.replace(/,/g, "")) === total;
  if (/^[1-9]\d{0,2}(?:\.\d{3})+(?:,\d+)?$/.test(raw))
    return Number(raw.replace(/\./g, "").replace(",", ".")) === total;
  return false;
}

export async function inspectPair(
  env: Env,
  open: BatchDraft[],
  canRead?: (hashes: string[]) => Promise<boolean>,
): Promise<PairReading> {
  if (open.length !== 2) throw Error("Expected a pair");
  const [a, b] = [open[0]!.pending, open[1]!.pending];
  const download = async (p: typeof a) => {
    if (!p.receiptFileId) throw Error("Missing photo");
    const file = await downloadTelegramFile(env.TELEGRAM_BOT_TOKEN, p.receiptFileId);
    const hash = receiptHash(file.bytes);
    if (p.receiptId && p.receiptId !== hash) throw Error("Changed photo");
    return { file, hash };
  };
  const [left, right] = await Promise.all([download(a), download(b)]);
  if (left.hash === right.hash) throw Error("Identical photos");
  if (canRead && !(await canRead([left.hash, right.hash]))) throw Error("Known photo");
  const output = await readExpenseFromImage(env, left.file, "", false, right.file);
  return reconcilePair(output, [left.hash,right.hash], a.receiptDetails, b.receiptDetails);
}

export function reconcilePair(output: string, hashes: PairReading["hashes"],
  x?: PairReading["details"], y?: PairReading["details"]): PairReading {
  const status = field(output, "PAIR_STATUS").toUpperCase();
  if (status === "SEPARATE") throw Error("Separate purchases");
  const conflict =
    (x?.invoiceDigest && y?.invoiceDigest && x.invoiceDigest !== y.invoiceDigest) ||
    (x?.paidTotal && y?.paidTotal && x.paidTotal !== y.paidTotal);
  if (status !== "OVERLAP" && (status !== "CONTINUATION" || conflict)) throw Error("Unclear overlap");
  const details = receiptDetails(output);
  const date = details.date;
  // Let the existing tender, date and shared-symbol rules check the country.
  // Only a quote found in the shop fields is eligible as location evidence.
  const currency = resolveReceiptCurrency(
    details,
    {
      source: "merchant",
      confidence: "high",
      country: field(output, "MERCHANT_COUNTRY"),
      quote: field(output, "COUNTRY_EVIDENCE"),
    },
    isIsoDate(date) ? date : todayLocal(),
  ).currency;
  const contradictsBoth =
    x?.paidTotal && y?.paidTotal && x.paidTotal !== details.paidTotal && y.paidTotal !== details.paidTotal;
  if (contradictsBoth || !details.paidTotal || !paymentSupports(field(output, "PAYMENT_LINE"), details.paidTotal)) {
    details.paidTotal = undefined;
  }
  // Only this reconciled transcript is passed downstream. Do not reintroduce
  // either crop's prices, guessed invoice identifiers or duplicated lines.
  const transcript = withoutInvoice(output)
    .split(/\r?\n/)
    .filter(
      (line) => !/^(\s|\*)*(?:PAIR_STATUS|PAYMENT_LINE|PAID_TOTAL|MERCHANT_COUNTRY|COUNTRY_EVIDENCE)\b/i.test(line),
    )
    .join("\n");
  return { hashes, details, transcript, currency };
}

export async function combineDrafts(
  env: Env,
  open: BatchDraft[],
  currency: Currency,
  reading: PairReading,
  confirmedTotal?: number,
): Promise<BatchDraft> {
  const [first, second] = open;
  if (!first || !second || open.length !== 2) throw Error("Expected a pair");
  const a = first.pending,
    b = second.pending;
  if (
    !a.receiptFileId ||
    !b.receiptFileId ||
    (a.receiptId && a.receiptId !== reading.hashes[0]) ||
    (b.receiptId && b.receiptId !== reading.hashes[1])
  )
    throw Error("Changed photo");
  const paidTotal = reading.details.paidTotal ?? confirmedTotal;
  if (!paidTotal || !Number.isFinite(paidTotal) || paidTotal <= 0) throw Error("Missing final charge");
  const details = { ...reading.details, paidTotal, partial: false, caption: currency };
  const input = [
    "Receipt extraction from two overlapping views, already aligned into ONE transcript.",
    reading.transcript,
    "PAID_TOTAL: " + paidTotal,
    "Confirmed currency: " + currency,
    confirmedTotal
      ? "The user confirmed this final charge."
      : "The final charge was checked against the printed payment line.",
    ...open
      .map((d) => d.pending.receiptDetails?.caption)
      .filter(Boolean)
      .map((c) => "User caption: " + c),
  ].join("\n");
  const draft = await parseExpenseText(
    env.OPENAI_API_KEY,
    input,
    {},
    {
      receipt: true,
      combined: true,
      receiptDetails: details,
      priorReceipt: { currency },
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
    ...(draft.incompleteLines ? ["A free item may be missing. Please check the lines."] : []),
    ...(confirmedTotal ? ["Using the total you provided."] : []),
    "Nothing saved yet. Check the items and total before saving.",
  ].join("\n");
  return {
    ...first,
    label: details.merchant || "Combined receipt",
    pending: {
      ...a,
      receiptId: reading.hashes[0],
      draft,
      question,
      receiptDetails: details,
      priorText: input,
      saveAgain: false,
      retryRead: undefined,
      secondPhoto: { fileId: b.receiptFileId, hash: reading.hashes[1] },
      approval: crypto.randomUUID().slice(0, 16),
      expiresAt: Date.now() + 30 * 60_000,
    },
  };
}
