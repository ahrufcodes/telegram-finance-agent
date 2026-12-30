import { expect, it } from "vitest";
import { normalizeDecision } from "../src/parse";
import { receiptDetails } from "../src/receipt-currency";
import { decision, item } from "./fixtures";

const paid = item("Scarf", 17.25, "SAR");
const free = { ...item("Scarf", 0, "SAR"), price_status: "free" };
function parse(items: unknown[], total = "17.25") {
  const text = "RECEIPT_CURRENCY: SAR\nPAID_TOTAL: " + total;
  return normalizeDecision(decision({items}), text, {receipt:true, receiptDetails:receiptDetails(text)});
}
it("requires a confirmed zero and a matching bill, never a missing value or a zero split", () => {
  expect(parse([paid,free]).intent).toBe("log");
  expect(parse([paid,{...free,price_status:"unknown"}]).intent).toBe("ask");
  expect(parse([paid,{...free,amount:null}]).intent).toBe("ask");
  expect(parse([paid,{...free,amount:-1}]).intent).toBe("ask");
  expect(parse([paid,{...free,split_count:2}]).intent).toBe("ask");
  expect(parse([paid,free],"17.26").totalMismatch).toBeDefined();
  expect(parse([paid,free],"UNKNOWN").intent).toBe("ask");
  expect(parse([free]).intent).toBe("ask");
  expect(normalizeDecision(decision({items:[free]}),"Scarf").intent).toBe("ask");
});

it("reconciles a buyer-confirmed total when the original total was unreadable", () => {
  const details = receiptDetails("RECEIPT_CURRENCY: SAR\nPAID_TOTAL: UNKNOWN");
  const draft = parse([paid,free],"UNKNOWN");
  const conversation = {history:[], updatedAt:Date.now(),pending:{
    priorText:"receipt", receiptId:"pending", question:draft.ask!, receiptDetails:details, draft, expiresAt:Date.now()+1000,
  }};
  const answer=decision({items:[paid,free],continues_receipt:"yes"});
  expect(normalizeDecision(answer,"17.25",{conversation}).intent).toBe("log");
  expect(normalizeDecision(answer,"19.00",{conversation}).intent).toBe("ask");
  expect(normalizeDecision(answer,"0",{conversation}).intent).toBe("ask");
  expect(normalizeDecision(decision({...answer,intent:"finance"}),"log the free one",{conversation}).reviewReceipt).toBe(true);
});
it("understands a repeated currency code without trusting conflicting amounts", () => {
  expect(parse([paid,free],"SAR 17.25").intent).toBe("log");
  expect(parse([paid,free],"17.25 SAR").intent).toBe("log");
  expect(parse([paid,free],"17.25 USD").intent).toBe("ask");
  expect(parse([paid,free],"17.25 17.25").intent).toBe("ask");
  expect(parse([{...paid,price_status:"unknown"},free]).intent).toBe("ask");
});
