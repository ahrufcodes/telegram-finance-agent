import { describe, afterEach, expect, it, vi } from "vitest";
import { receiptDetails, resolveReceiptCurrency } from "../src/receipt-currency";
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

describe("receipt currency evidence", () => {
  const merchant = (quote: string, country: string) => ({source:"merchant",country,quote,confidence:"high"});
  const local = (location: string, mark = "") => receiptDetails([
    "MERCHANT_LOCATION: " + location, "RECEIPT_CURRENCY: " + (mark ? "SHARED" : "NOT_PRINTED"), "CURRENCY_MARK: " + mark,
  ].join("\n"));
  const today = "2026-10-01";

  // The parser identifies a region. The app independently checks the quoted evidence and currency.
  it.each([
    ["Dammam","SA","SAR"],["Muscat","OM","OMR"],["الدمام","SA","SAR"],["مَسْقَط","OM","OMR"],
    ["Jeddah, KSA","SA","SAR"],["الرياض","SA","SAR"],["São Paulo","BR","BRL"],["Sarajevo","BA","BAM"],
    ["Zürich","CH","CHF"],["上海","CN","CNY"],["Zanzibar","TZ","TZS"],["Nairobi","KE","KES"],
  ])("uses the legal tender for a supported branch in %s", (place,country,currency) => {
    expect(resolveReceiptCurrency(local(place),merchant(place,country),today)).toEqual({currency,country});
  });
  it.each([
    ["Toronto","CA","$","CAD"],["Auckland","NZ","$","NZD"],["札幌","JP","￥","JPY"],["Stockholm","SE","kr","SEK"],
  ])("checks a shared symbol with the shop in %s", (place,country,mark,currency) => {
    expect(resolveReceiptCurrency(local(place,mark),merchant(place,country),today).currency).toBe(currency);
  });
  it("respects purchase dates, including a currency transition with overlapping tenders",()=>{
    const bill = local("Zagreb"), proof = merchant("Zagreb","HR");
    expect(resolveReceiptCurrency(bill,proof,"2022-12-31").currency).toBe("HRK");
    expect(resolveReceiptCurrency(bill,proof,"2023-01-14").currency).toBeUndefined();
    const previous = resolveReceiptCurrency(bill,proof,"2023-01-15");
    expect(previous.currency).toBe("EUR");
    expect(resolveReceiptCurrency(bill,{}, "2022-12-31", "December 31, 2022", previous).currency).toBe("HRK");
  });
  it("keeps user corrections and explicit charges ahead of location",()=>{
    const bill = receiptDetails("MERCHANT_LOCATION: Osaka\nRECEIPT_CURRENCY: USD","Paid in AED");
    const override = {source:"user_currency",quote:"AED",currency:"AED",confidence:"high"};
    expect(resolveReceiptCurrency(bill,override,today).currency).toBe("AED");
    expect(resolveReceiptCurrency(bill,merchant("Osaka","JP"),today).currency).toBe("USD");
    expect(resolveReceiptCurrency(bill,{...override,quote:"EUR",currency:"EUR"},today).currency).toBe("USD");
    expect(resolveReceiptCurrency(bill,{},today,"CAD").currency).toBe("CAD");
    const result = normalizeDecision(decision({items:[item("Tea",50,"JPY")]}),"tea", {receipt:true,receiptDetails:bill});
    expect(result.items[0]?.currency).toBe("USD");
  });
  it("does not interpret an itemization caption or a bare symbol as a currency override",()=>{
    for (const caption of ["all", "total only", "$", "¥", "try"]) {
      expect(resolveReceiptCurrency({...local("Toronto","$"),caption},merchant("Toronto","CA"),today).currency).toBe("CAD");
    }
  });
  it("can use corroborating merchant clues in the original script",()=>{
    const bill = receiptDetails("RECEIPT_CURRENCY: NOT_PRINTED\nMERCHANT_CLUES: +81, .co.jp");
    expect(resolveReceiptCurrency(bill,merchant("+81, .co.jp","JP"),today).currency).toBe("JPY");
  });
  it("rejects unmatched quotes, weak evidence, conflicting marks and multiple currencies",()=>{
    const bill = local("Springfield");
    const proof = merchant("Springfield","US");
    for (const [details,evidence] of [
      [local("Singapore"),merchant("IN","IN")],
      [bill, {...proof,confidence:"low"}], [bill,{...proof,source:"unclear"}], [bill,merchant("Denver","US")],
      [local("UNKNOWN"),merchant("UNKNOWN","US")], [bill,merchant("Springfield","ZZ")],
      [local("大阪","$"),merchant("大阪","JP")], [local("Panamá"),merchant("Panamá","PA")],
      [receiptDetails("RECEIPT_CURRENCY: NOT_PRINTED\nShip to: Springfield\nSpringfield Coffee"),proof],
      [{...bill,printed:"MULTIPLE"},proof], [{...bill,printed:"UNCLEAR"},proof],
      [receiptDetails("RECEIPT_CURRENCY: USD\nRECEIPT_CURRENCY: EUR"),proof],
    ] as const) {
      expect(resolveReceiptCurrency(details,evidence,today).currency).toBeUndefined();
    }
  });
  it.each(["USD","DEFAULT","RWF",""])("does not accept a model guess of '%s' without evidence",currency=>{
    const result = normalizeDecision(decision({items:[item("Lunch",35,currency)]}),"receipt",{
      receipt:true,receiptDetails:local("UNKNOWN","$"),
      trips:[{name:"Holiday",currency:"EUR",from:"2026-09-01",to:"2026-11-01"}],
    });
    expect(result.intent).toBe("ask");
    expect(result.ask).toContain("city or country");
    expect(result.items[0]?.currency).toBeNull();
  });
});

it("checks the original full amount on splits and fractional values in minor units",()=>{
  for (const [currency,total,count] of [["SAR",37.50,3],["KWD",5.125,5],["JPY",300,3]] as const) {
    const items=[{...item("Dinner",total,currency),split_count:count}];
    const result=normalizeDecision(decision({items}),"receipt",{
      receipt:true,receiptDetails:receiptDetails("PAID_TOTAL: "+total+"\nRECEIPT_CURRENCY: "+currency),
    });
    expect(result.intent).toBe("log");
    expect(result.items[0]?.amount).toBe(total/count);
  }
  const cents=normalizeDecision(decision({items:[item("Tea",0.1),item("Coffee",0.2)]}),
    "PAID_TOTAL: 0.30\nRECEIPT_CURRENCY: EUR",{receipt:true});
  expect(cents.intent).toBe("log");
});

it("discards unusable rate tables instead of saving invalid conversions",async()=>{
  const kv = {get:async()=>({fxDate:todayInKigali(),rates:{SAR:3.75},rwfPerUsd:0,ngnPerUsd:1600}),put:vi.fn()} as unknown as KVNamespace;
  vi.stubGlobal("fetch",vi.fn(async()=>Response.json({rates:{RWF:1500,NGN:1600,SAR:3.75}})));
  const fx = await getDailyFx(kv);
  expect(convertAmounts(3.75,"SAR",fx).amountRwf).toBe(1500);
  expect(kv.put).toHaveBeenCalledOnce();
});

it("uses a visible branch for an unmarked charge, keeping conflicting or ungrounded countries unresolved", () => {
  const tokens = [
    "RECEIPT_CURRENCY: NOT_PRINTED", "MERCHANT_COUNTRY: SA", "MERCHANT_LOCATION: الدمام، المملكة العربية السعودية",
    "COUNTRY_EVIDENCE: الدمام", "PAID_TOTAL: ١٬٢٣٤٫٥٠", "RECEIPT_DATE: ٢٠٢٤-٠٣-١٤",
  ];
  const details = receiptDetails(tokens.join("\n"));
  expect(details).toMatchObject({paidTotal:1234.5,date:"2024-03-14"});
  const check = (evidence: Record<string, string>, overrides = {}) =>
    resolveReceiptCurrency({...details,...overrides}, evidence, "2024-03-14").currency;
  expect(check({source:"none"})).toBe("SAR");
  expect(check({source:"merchant",country:"CA",confidence:"high"})).toBeUndefined();
  expect(check({source:"none"},{countryQuote:"unseen"})).toBeUndefined();
  expect(check({source:"none"},{printed:"UNCLEAR"})).toBeUndefined();
  expect(check({source:"none"},{printed:"AED"})).toBe("AED");
});

it("checks shared currency names against the active stay and respects foreign qualifiers", () => {
  const trips = [{name:"Saudi Arabia",from:"2026-09-20",to:"2026-11-01",currency:"SAR" as const}];
  const buy = (input:string,currency:string,active=true) => normalizeDecision(
    decision({items:[item("Tea",12,currency)]}), input, {trips:active ? trips:[]});
  expect(buy("tea 12 riyals","SAR",false).intent).toBe("ask");
  expect(buy("tea 12 riyals","SAR").intent).toBe("log");
  expect(buy("tea 12 riyals","QAR").intent).toBe("ask");
  expect(buy("tea 12 Qatari riyals","SAR").intent).toBe("ask");
  expect(buy("tea 12 Qatari riyals","QAR").intent).toBe("log");
  expect(buy("شاي ١٢ ريال قطري","QAR").intent).toBe("log");
  expect(buy("tea 12 dinars","KWD").intent).toBe("ask");
  expect(buy("tea 12 Kuwaiti dinars","KWD").intent).toBe("log");
  expect(buy("tea 12 dollars","USD").intent).toBe("log");
});
