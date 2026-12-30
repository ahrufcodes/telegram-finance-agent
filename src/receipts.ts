import { createHash } from "node:crypto";
import type { ReceiptDetails } from "./receipt-currency";
import type { ParsedItem } from "./types";
import type { SheetExpenseRow } from "./sheets";

export function receiptHash(bytes: ArrayBuffer): string {
  return createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
}

// The first part catches an identical file even with a different caption.
// A second fingerprint catches a resized upload with the same purchased items.
export function receiptId(fileHash: string, items: ParsedItem[], details?: ReceiptDetails, repeat = false, second?: string): string {
  // Optional no-charge extras can disappear on a second scan. Compare the
  // paid items so a different reading of the same offer cannot double-post it.
  const lines = items.filter(item => !item.free).map(item => JSON.stringify([
    item.expense_date, item.currency, item.amount,
    item.description.toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, " ").trim(),
  ])).sort();
  // An intentional repeat is a distinct bill even when the identical photo is reused.
  const group = repeat ? "~" + crypto.randomUUID() : "";
  const base = fileHash + "." + createHash("sha256").update(JSON.stringify(lines)).digest("hex") + group + (second ? "+" + second : "");
  // Optional suffix for new scans. Legacy file.purchase fingerprints stay usable.
  if (!details?.merchant && !details?.invoiceDigest) return base;
  return base + "." + (details.invoiceDigest ?? "") + "." + (details.merchant ?? "").replace(/\s+/g, " ");
}

export function receiptIdentity(id: string) {
  const [file, purchase, invoice, ...name] = id.split(".");
  const [fingerprint, part] = purchase?.split("+") ?? [];
  const second = part && /^[a-f0-9]{64}$/.test(part) ? part : undefined;
  return { file, second, purchase: fingerprint?.split("~")[0], invoice, merchant: name.join(".").trim() };
}

export function duplicateWarning(rows: SheetExpenseRow[], id: string): string | undefined {
  const { file, second, purchase, invoice, merchant } = receiptIdentity(id);
  const match = rows.find(row => {
    if (!row.receiptId) return false;
    const saved = receiptIdentity(row.receiptId);
    if (file === saved.file || file === saved.second || (second && (second === saved.file || second === saved.second))) return true;
    if (!purchase || purchase !== saved.purchase) return false;
    // Different shops can sell the exact same items on the same day.
    if (invoice && saved.invoice && invoice !== saved.invoice) return false;
    if (merchant && saved.merchant && merchant.toLowerCase() !== saved.merchant.toLowerCase()) return false;
    return true;
  });
  if (!match) return;
  return `This receipt looks like a previous entry (#${match.rowNumber}, ${match.description}, ${match.expenseDate}). ` +
    'I skipped it. To record another purchase, resend the photo with “save again” on its own caption line.';
}
