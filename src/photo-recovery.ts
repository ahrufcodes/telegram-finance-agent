import { receiptDetails } from "./receipt-currency";
import type { BatchDraft, PhotoRun } from "./photo-batches";
import type { ConversationStorage } from "./session";
import type { PendingSession } from "./types";

export type PhotoStage = "download" | "sheet" | "vision" | "parser" | "fx" | "archive";
export type PhotoSource = {
  stage: PhotoStage;
  caption: string;
  hash?: string;
  extraction?: string;
  details?: PendingSession["receiptDetails"];
};

const explain: Record<PhotoStage, string> = {
  download: "I couldn’t download the photo from Telegram.",
  sheet: "I couldn’t check your purchases in Google Sheets.",
  vision: "I couldn’t read the image.",
  parser: "I couldn’t verify the purchase details.",
  fx: "The exchange rate wasn’t available.",
  archive: "I couldn’t store the image.",
};

// Keep the original file reference and any verified OCR evidence, never a
// candidate write. Retrying must produce a new preview and require approval.
export function keepForReview(run: PhotoRun, messageId: number, fileId: string) {
  const source = run.source;
  if (!source || run.result.status !== "failed") return;
  const question = (run.result.sheetIssue ?? explain[source.stage]) + " Tap Recheck to try again.";
  run.pending = {
    receiptId: source.hash,
    receiptMessageId: messageId,
    receiptFileId: fileId,
    receiptDetails: source.details ?? receiptDetails("", source.caption),
    priorText: source.extraction ?? "",
    retryRead: true,
    question,
    kind: "log",
    draft: { intent: "ask", items: [], edit: null, ask: question, people: [] },
    expiresAt: Date.now() + 30 * 60_000,
  };
  Object.assign(run.result, { status: "pending", question, retryRead: true });
}

// Look up unfinished work before calling the sheet, OCR or interpretation
// service. Either half of an approved-but-unsaved pair leads to its one preview.
export async function resumePhoto(storage: ConversationStorage, run: PhotoRun, fileId: string, hash?: string) {
  const drafts = await storage.list<BatchDraft>({ prefix: "photo-draft:" });
  const found = [...drafts.values()].find(
    ({ pending: p }) =>
      p.expiresAt > Date.now() &&
      (p.receiptFileId === fileId ||
        p.secondPhoto?.fileId === fileId ||
        (hash && (p.receiptId === hash || p.secondPhoto?.hash === hash))),
  );
  if (!found) return false;
  const { number, messageId, label, pending } = found;
  // An explicit resend near the end of a draft's lifetime should leave enough
  // time to finish the review. Never revive expired drafts or stale approvals.
  if (!pending.approval && pending.expiresAt - Date.now() < 5 * 60_000) {
    pending.expiresAt = Date.now() + 30 * 60_000;
    await storage.put("photo-draft:" + messageId, found);
  }
  Object.assign(run.result, {
    number,
    messageId,
    label,
    status: "pending",
    resumed: true,
    question: pending.question,
    approval: pending.approval,
    retryRead: pending.retryRead,
  });
  // Do not store a second draft under the incoming message ID.
  return true;
}

// Avoid recording exception text, OCR, response bodies, or provider URLs.
export function photoFailureStatus(error: unknown) {
  if (!(error instanceof Error)) return;
  const status = error.message.match(
    /^(?:OpenAI vision|Voice transcription|Expense interpretation|Telegram file download) failed \((\d{3})\)/,
  )?.[1];
  return status ? Number(status) : undefined;
}
