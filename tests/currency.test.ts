import { afterEach, expect, it, vi } from "vitest";
import { currencyInText, parseCurrency } from "../src/currency";
import { convertAmounts, getDailyFx, todayInKigali } from "../src/fx";
import { formatMoney } from "../src/format";
import { answerExpenseQuery, queryNeedsExchangeRate } from "../src/queries";
import { normalizeDecision } from "../src/parse";
import type { ExpenseQuery } from "../src/types";
import { decision, item, row } from "./fixtures";

afterEach(() => vi.unstubAllGlobals());
const rates = { rwfPerUsd: 1500, ngnPerUsd: 1600, rates: { SAR: 3.75, EUR: 0.9 },
  fxDate: "2026-10-01", source: "test" };
const query: ExpenseQuery = { from: "", to: "", category: "", person: "", search: "", currency: "SAR", view: "total" };

it("recognizes currency names and codes and formats their minor units", () => {
  expect(currencyInText("Lunch 35 Saudi riyals")).toBe("SAR");
  expect(currencyInText("taxi 50 ر.س")).toBe("SAR");
  expect(currencyInText("coffee SAR12")).toBe("SAR");
  expect(parseCurrency(" aed ")).toBe("AED");
  expect(parseCurrency("ZZZ")).toBeNull();
  expect(formatMoney(1200, "JPY")).toBe("1,200 JPY");
  expect(formatMoney(1.234, "KWD")).toBe("1.234 KWD");
});

it("uses the full daily table when an old two-rate cache is present", async () => {
  const store = new Map<string, string>([[`fx:${todayInKigali()}`, JSON.stringify({ rwfPerUsd: 1400, ngnPerUsd: 1500 })]]);
  const kv = {
    get: async (key: string) => JSON.parse(store.get(key) ?? "null"),
    put: async (key: string, value: string) => { store.set(key, value); },
  } as KVNamespace;
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ rates: { RWF: 1500, NGN: 1600, SAR: 3.75 } })));
  const fx = await getDailyFx(kv);
  expect(convertAmounts(37.5, "SAR", fx)).toEqual({ amountUsd: 10, amountNgn: 16000, amountRwf: 15000 });
  expect(await getDailyFx(kv)).toEqual(fx);
  expect(fetch).toHaveBeenCalledOnce();
  expect(() => convertAmounts(50, "AED", fx)).toThrow("AED");
});

it("doesn't relabel a query or partially apply an edit with an unknown currency", () => {
  expect(normalizeDecision(decision({ intent: "query", query: { ...query, currency: "ZZZ" } }), "in ZZZ?").intent).toBe("ask");
  expect(normalizeDecision(decision({ intent: "edit", target_row: 2, edit: { ...decision().edit, amount: 20, currency: "ZZZ" } }),
    "change last to 20 ZZZ", { recentRows: [row()] }).intent).toBe("ask");
  expect(normalizeDecision(decision({ items: [item("lunch", 35, "sar"), item("coffee", 4, "EUR")] }),
    "Lunch 35 SAR and coffee 4 EUR").items.map(entry => entry.currency)).toEqual(["SAR", "EUR"]);
});

it("queries original SAR amounts exactly and converts only other matched currencies", () => {
  const saudi = row({ currencyOriginal: "SAR", amountOriginal: 15, expenseDate: "2026-10-12" });
  const euro = row({ currencyOriginal: "EUR", amountOriginal: 9, amountUsd: 10, originalPerUsd: 0.9, expenseDate: "2026-09-01" });
  const october = { ...query, from: "2026-10-01", to: "2026-10-31" };
  expect(queryNeedsExchangeRate([saudi, euro], october)).toBe(false);
  expect(answerExpenseQuery([saudi, euro], october)).toContain("logged 15.00 SAR");
  const comparison = { ...october, compareFrom: "2026-09-01", compareTo: "2026-09-30" };
  expect(queryNeedsExchangeRate([saudi, euro], comparison)).toBe(true);
  const answer = answerExpenseQuery([saudi, euro], comparison, "", rates);
  expect(answer).toContain("22.50 SAR less than about 37.50 SAR");
  expect(answer).toContain(rates.fxDate);
});
