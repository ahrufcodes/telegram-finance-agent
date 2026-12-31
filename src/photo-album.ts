import { receiptDetails, standaloneCode } from "./receipt-currency";
import { combineDrafts, inspectPair } from "./receipt-sections";
import { confirmedMatch } from "./receipt-matches";
import { duplicateWarning } from "./receipts";
import { listExpenseRows } from "./sheets";
import { SheetsError } from "./sheets-error";
import { pairPrompt } from "./photo-choices";
import type { BatchDraft } from "./photo-batches";

type Upload = { fileId: string; messageId: number; caption?: string };

// A fresh two-photo album gets one joint reading before either photo can
// independently post to the sheet. A match only creates a review, never a sale.
export async function prepareAlbum(env: Env, store: DurableObjectStorage, photos: Upload[], open: BatchDraft[]) {
  if (photos.length !== 2 || photos.some((p) => /^save again[.!]?$/im.test(p.caption?.trim() ?? ""))) return;
  const prior = open.filter(({ pending: d }) =>
    photos.some((p) => p.fileId === d.receiptFileId || p.fileId === d.secondPhoto?.fileId),
  );
  // A full resend can reuse the previous reading. With just one pending half,
  // keep that draft first so its number and Telegram ID survive the review.
  if (prior.length > 1 || prior[0]?.pending.approval || prior[0]?.pending.secondPhoto) return;
  const existing = prior[0];
  const other = open.filter((d) => d !== existing);
  const fresh = photos.filter((p) => p.fileId !== existing?.pending.receiptFileId);
  if (existing && fresh.length !== 1) return;
  const offset = open.at(-1)?.number ?? 0;
  const question = "I have these photos together. Review as one receipt or recheck each separately.";
  const drafts = fresh.map(
    ({ messageId, fileId, caption }, index): BatchDraft => ({
      messageId,
      number: offset + index + 1,
      label: "",
      pending: {
        receiptMessageId: messageId,
        receiptFileId: fileId,
        priorText: "",
        kind: "log",
        receiptDetails: receiptDetails("", caption),
        question,
        draft: { intent: "ask", items: [], edit: null, people: [], ask: question },
        expiresAt: Date.now() + 30 * 60_000,
      },
    }),
  );
  if (existing) {
    const pending = { ...existing.pending, expiresAt: Date.now() + 30 * 60_000 };
    pending.receiptDetails = { ...(pending.receiptDetails ?? receiptDetails("")) };
    drafts.unshift({ ...existing, pending });
  }
  try {
    const reading = await inspectPair(env, drafts, async (hashes) => {
      // Use the ordinary resume / duplicate flow for a known image, including
      // a forwarded copy that Telegram gave a different file ID.
      const rows = await listExpenseRows(env);
      for (const hash of hashes) {
        if (
          other.some(({ pending: p }) => hash === p.receiptId || hash === p.secondPhoto?.hash) ||
          duplicateWarning(rows, hash) ||
          (await confirmedMatch(store, rows, hash))
        )
          return false;
      }
      return true;
    });
    for (const [index, draft] of drafts.entries()) {
      draft.pending.receiptId = reading.hashes[index];
      draft.pending.retryRead = undefined;
      draft.pending.receiptDetails!.partial = true;
    }
    const codes = new Set(photos.map((p) => standaloneCode(p.caption ?? "")).filter(Boolean));
    const currency = codes.size === 1 ? [...codes][0] || undefined : codes.size ? undefined : reading.currency;
    const prompt = pairPrompt(
      [...other, ...drafts].sort((a, b) => a.number - b.number),
      drafts,
      reading,
      currency,
    );
    if (!currency || !reading.details.paidTotal) {
      return { drafts, ...prompt };
    }
    const preview = await combineDrafts(env, drafts, currency, reading);
    return { drafts: [preview], text: preview.pending.question, choice: undefined };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "";
    if (reason === "Known photo" || reason === "Identical photos") return;
    if (reason === "Separate purchases") return "separate" as const;
    // A provider error or uncertain match must never turn a possible pair
    // into two automatic writes. Keep both Telegram references for retry.
    for (const d of drafts) if (d.messageId !== existing?.messageId) d.pending.retryRead = true;
    if (error instanceof SheetsError) {
      console.error("Receipt album check failed", error.details);
      return {
        drafts, choice: undefined,
        text: error.explanation + " Nothing saved. I kept both photos for review. Use /pending to retry.",
      };
    }
    const issue =
      reason === "Unclear overlap"
        ? "I’m unsure whether these are one receipt or two."
        : reason === "Unverified reading"
          ? "I couldn’t reconcile the items with one payment."
          : "I couldn’t finish reading these photos together.";
    return {
      drafts,
      choice: undefined,
      text: issue + " Nothing saved. Tap Review as one receipt to retry, or recheck each photo separately.",
    };
  }
}
