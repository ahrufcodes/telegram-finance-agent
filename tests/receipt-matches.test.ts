import { afterEach, expect, it, vi } from "vitest";
import { receiptDetails, withoutInvoice } from "../src/receipt-currency";
import { loadMatch, openMatches, proposeMatch } from "../src/receipt-matches";
import { duplicateWarning, receiptId, receiptIdentity } from "../src/receipts";
import type { ParsedItem } from "../src/types";
import { MemoryStorage, row } from "./fixtures";

const env = { COHERE_CHAT_MODEL: "configured-model" } as Env;
const scan: ParsedItem[] = [
  { description: "Lunch special", amount: 6000, currency: "RWF", expense_date: "2026-10-01", tags: ["food"] },
];
const id = receiptId("new", scan);
const model = (candidate = 1) => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({
      message: { content: [{ text: JSON.stringify({ receipt_match: "review", candidate }) }] },
    }),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
};
afterEach(() => vi.unstubAllGlobals());

it("does not call the model for unrelated or cross-currency entries", async () => {
  const fetch = model();
  const rows = [
    row({ description: "Train ticket", amountOriginal: 3100 }),
    row({ rowNumber: 3, currencyOriginal: "USD" }),
  ];
  expect(await proposeMatch(env, new MemoryStorage(), rows, id, "upload", scan)).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it("compares the full split bill and sends a bounded set of summaries without notes or IDs", async () => {
  const fetch = model();
  const rows = Array.from({ length: 12 }, (_, i) => row({ rowNumber: i + 2, expenseDate: "2026-09-30" }));
  rows.push(
    row({
      rowNumber: 14,
      split: { count: 2, total: 6000, frontedFor: "guest" },
      amountOriginal: 3000,
      rawText: "private notes",
      entryId: "db-identifier",
    }),
  );
  const card = await proposeMatch(env, new MemoryStorage(), rows, id, "upload-token", scan);
  expect(card?.saved).toContain("#14");
  expect(card?.attach).toBe(true);
  const body = JSON.parse(String(fetch.mock.calls[0]![1].body));
  expect(body.model).toBe("configured-model");
  const content = body.messages[1].content;
  const payload = JSON.parse(content);
  expect(payload.candidates).toHaveLength(8);
  expect(payload.candidates[0].total).toBe(6000);
  expect(content).not.toMatch(/guest|private notes|db-identifier|upload-token|entryId|rowNumber/);
});

it("compares hashed invoice references across OCR variations without repeating them in the prompt", async () => {
  const fetch = model();
  const text = "MERCHANT_NAME: Studio Co. Ltd.\n**INVOICE_NUMBER:** DX 101";
  const before = receiptId("old", scan, receiptDetails(text));
  const after = receiptId("new", scan, receiptDetails("INVOICE_NUMBER: dx101"));
  expect(receiptIdentity(before).merchant).toBe("Studio Co. Ltd.");
  expect(receiptIdentity(before).invoice).toBe(receiptIdentity(after).invoice);
  expect(receiptIdentity(before).invoice).toHaveLength(64);
  expect(withoutInvoice(text)).toBe("MERCHANT_NAME: Studio Co. Ltd.");
  const original = row({ receiptId: before, amountOriginal: 6010, expenseDate: "2026-09-30" });
  const card = await proposeMatch(env, new MemoryStorage(), [original], after, "upload", scan);
  expect(card?.attach).toBe(false);
  const prompt = JSON.parse(String(fetch.mock.calls[0]![1].body)).messages[1].content;
  expect(JSON.parse(prompt).candidates[0].invoice).toBe("same");
  expect(prompt).not.toContain(receiptIdentity(before).invoice!);
  expect(prompt).not.toMatch(/dx\s*101/i);
});

it("keeps legacy fingerprints, distinguishes repeats and checks merchant conflicts", () => {
  const before = receiptId("old", scan, receiptDetails("MERCHANT_NAME: Market"));
  const other = receiptId("another", scan, receiptDetails("MERCHANT_NAME: Supper Club"));
  expect(duplicateWarning([row({ receiptId: before })], other)).toBeUndefined();
  expect(duplicateWarning([row({ receiptId: before })], id)).toContain("previous entry");
  const repeated = receiptId("new", scan, undefined, true);
  expect(repeated).not.toBe(id);
  expect(duplicateWarning([row({ receiptId: repeated })], receiptId("copy", scan))).toContain("previous entry");
});

it("reuses an unchanged review and retires it if an equivalent scan has since been saved", async () => {
  const fetch = model();
  const storage = new MemoryStorage();
  const rows = [row()];
  const first = await proposeMatch(env, storage, rows, id, "upload", scan);
  expect(await proposeMatch(env, storage, rows, id, "upload", scan)).toEqual(first);
  expect(fetch).toHaveBeenCalledOnce();
  rows.push(row({ rowNumber: 3, receiptId: receiptId("different-file", scan) }));
  expect(await loadMatch(storage, first!.id, rows)).toBeUndefined();
  expect(await openMatches(storage)).toHaveLength(0);
});

it("never offers attachment for a different total, even if the model suggests a match", async () => {
  model();
  const card = await proposeMatch(
    env,
    new MemoryStorage(),
    [row({ description: "Lunch special", amountOriginal: 6100 })],
    id,
    "upload",
    scan,
  );
  expect(card).toBeDefined();
  expect(card?.attach).toBe(false);
});
