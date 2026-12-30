import { createHash } from "node:crypto";
import type { ParsedItem } from "./types";
import type { SheetExpenseRow } from "./sheets";

export function receiptHash(bytes: ArrayBuffer): string {
  return createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
}

// The first part catches an identical file even with a different caption.
// A second fingerprint catches a resized upload with the same purchased items.
export function receiptId(fileHash: string, items: ParsedItem[]): string {
  // Optional no-charge extras can disappear on a second scan. Compare the
  // paid items so a different reading of the same offer cannot double-post it.
  const lines = items.filter(item => !item.free).map(item => JSON.stringify([
    item.expense_date, item.currency, item.amount,
    item.description.toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, " ").trim(),
  ])).sort();
  return `${fileHash}.${createHash("sha256").update(JSON.stringify(lines)).digest("hex")}`;
}

export function duplicateWarning(rows: SheetExpenseRow[], id: string): string | undefined {
  const [file, purchase] = id.split(".");
  const match = rows.find(row => {
    if (!row.receiptId) return false;
    const [savedFile, savedPurchase] = row.receiptId.split(".");
    return file === savedFile || (purchase && purchase === savedPurchase);
  });
  if (!match) return;
  return `This receipt looks like a previous entry (#${match.rowNumber}, ${match.description}, ${match.expenseDate}). ` +
    'I skipped it. To record another purchase, resend the photo with “save again” on its own caption line.';
}
