import { readExpenseFromImage } from "../../src/vision";
import { transcribeVoice } from "../../src/transcribe";
import { parseExpenseText } from "../../src/parse";
import { receiptDetails, withoutInvoice } from "../../src/receipt-currency";
import { combineDrafts, reconcilePair } from "../../src/receipt-sections";
import type { BatchDraft } from "../../src/photo-batches";

// Fixtures are generated from the fictional bill and the fixed voice line
// only. The examples use no Telegram, storage or ledger connections.
type File = { filename: string; bytes: ArrayBuffer; mime: string };
export async function evaluateVoice(key: string, voice: File) {
  const input = await transcribeVoice(key, voice);
  const r = await parseExpenseText(key, input);
  return (
    r.intent === "log" &&
    r.items.length === 2 &&
    r.items.every((i) => i.currency === "SAR") &&
    r.items
      .map((i) => i.amount)
      .sort((a, b) => a - b)
      .join(",") === "12,35"
  );
}

export async function evaluateImages(key: string, file: File, second?: File) {
  const env = { OPENAI_API_KEY: key } as Env;
  const t = withoutInvoice(await readExpenseFromImage(env, file, "", false, second));
  const parse = async () => {
    if (!second) {
      const r = await parseExpenseText(
        key,
        "Receipt extraction (may contain errors):\n" + t + "\nUser caption: (none)",
        {},
        { receipt: true, receiptDetails: receiptDetails(t) },
      );
      return r.intent === "log" ? r.items : [];
    }
    const reading = reconcilePair(t, ["a", "b"]);
    if (!reading.currency || !reading.details.paidTotal) return [];
    const drafts: BatchDraft[] = reading.hashes.map((hash, i) => ({
      messageId: i + 1,
      number: i + 1,
      label: "",
      pending: {
        receiptId: hash,
        receiptFileId: hash,
        priorText: "",
        question: "",
        expiresAt: Date.now() + 60_000,
        draft: { intent: "ask", ask: "", items: [], edit: null, people: [] },
      },
    }));
    const preview = await combineDrafts(env, drafts, reading.currency, reading);
    return preview.pending.approval ? preview.pending.draft.items : [];
  };
  const items = await parse();
  return (
    items.length === 8 &&
    items.some((i) => i.free && i.amount === 0) &&
    items.every((i) => i.currency === "SAR" && i.expense_date === "2024-03-14") &&
    items.reduce((sum, i) => sum + i.amount, 0) === 66
  );
}
