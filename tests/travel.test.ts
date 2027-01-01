import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { normalizeDecision } from "../src/parse";
import { applySettings, budgetAlert, getPreferences, settingsCommand } from "../src/settings";
import { answerExpenseQuery, filterExpenses, queryNeedsExchangeRate } from "../src/queries";
import { monthQuery } from "../src/digests";
import { decision, item, MemoryStorage, row } from "./fixtures";
import type { Preferences, Trip } from "../src/types";

const trip: Trip = { name: "Saudi Arabia", from: "2026-12-22", to: "2027-01-10", currency: "SAR" };
const env = {} as Env;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-28T10:00:00Z"));
});
afterEach(() => vi.useRealTimers());

it("applies inclusive travel dates per purchase and respects explicit payments", () => {
  const items = [
    { ...item("bread", 2000, "DEFAULT"), expense_date: "2026-12-21" },
    { ...item("moto", 12, "DEFAULT"), expense_date: trip.from },
    { ...item("coffee", 3, "USD"), expense_date: trip.from },
    { ...item("taxi", 50, "DEFAULT"), expense_date: trip.to },
    { ...item("lunch", 5000, "DEFAULT"), expense_date: "2027-01-11" },
  ];
  const result = normalizeDecision(decision({ items }), "my recent purchases", { trips: [trip] });
  expect(result.items.map(entry => [entry.currency, entry.trip])).toEqual([
    ["RWF", undefined], ["SAR", trip.name], ["USD", trip.name], ["SAR", trip.name], ["RWF", undefined],
  ]);
  expect(normalizeDecision(decision({items:[{ ...items[1], recipient:"mum" }]}), "sent mum 12", {trips:[trip]}).intent).toBe("ask");
});

it("retains travel dates after the conversation expires and falls back to RWF after the last day", async () => {
  const store = new MemoryStorage();
  await applySettings(env, store, {trips:[]}, { action:"start_trip", trip }, []);
  vi.setSystemTime(new Date("2027-01-10T22:01:00Z"));
  const prefs = await getPreferences(store);
  expect(await applySettings(env, store, prefs, {action:"show_trip"}, [])).toContain("default to RWF");
  expect(prefs.trips).toEqual([trip]);
});

it("rejects invalid dates, overlaps, invalid budgets and settings from receipt text", async () => {
  const store = new MemoryStorage();
  expect(typeof settingsCommand("/trip", "SAR 2027-02-30 Riyadh")).toBe("string");
  expect(typeof settingsCommand("/budget", "10 ZZZ")).toBe("string");
  expect(await applySettings(env, store, {trips:[trip]}, {action:"start_trip",trip}, [])).toContain("already set");
  expect(await applySettings(env, store, {trips:[]}, {action:"set_budget",budget:{amount:0,currency:"RWF"}}, [])).toContain("Try /budget");
  expect(store.values.size).toBe(0);
  const change = decision({intent:"settings", settings:{action:"clear_budget"}});
  expect(normalizeDecision(change, "disable my budget", {receipt:true}).intent).toBe("ask");
  expect(normalizeDecision(change, "don't disable my budget").intent).toBe("ask");
  expect(normalizeDecision(decision(), "set my daily budget to 150 SAR").intent).toBe("ask");
  const monthly = decision({intent:"settings", settings:{action:"set_budget",amount:150,currency:"SAR"}});
  expect(normalizeDecision(monthly, "set a monthly budget of 150 SAR").intent).toBe("ask");
});

it("combines thresholds when one purchase exceeds the daily limit and resets the next day", async () => {
  const store = new MemoryStorage();
  const prefs: Preferences = {trips:[],budget:{amount:100,currency:"SAR"}};
  const fx = { fxDate:"2026-12-28",source:"fixture",rwfPerUsd:1500,ngnPerUsd:1600 };
  const change = { ...row({currencyOriginal:"SAR",amountOriginal:102,expenseDate:"2026-12-28"}), fx };
  expect((await budgetAlert(env, store, prefs, [], [change], fx)).text).toContain("80% and 100%");
  expect((await budgetAlert(env, store, await getPreferences(store), [], [change], fx)).text).toBe("");
  vi.advanceTimersByTime(86400000);
  expect((await budgetAlert(env, store, prefs, [], [change], fx)).text).toBe("");
  const next = { ...change, expenseDate:"2026-12-29",amountOriginal:80 };
  expect((await budgetAlert(env, store, prefs, [change], [next], fx)).text).toContain("20.00 SAR left");
});

it("distinguishes payment currency, method, trip and display currency for totals and lists", () => {
  const query = monthQuery("2026-12")!;
  const base = { trip:"Saudi Arabia", expenseDate:"2026-12-28", paymentMethod:"card" as const };
  const rows = [
    row({...base,currencyOriginal:"SAR",amountOriginal:15,amountRwf:6000}),
    row({...base,currencyOriginal:"USD",amountOriginal:2,amountRwf:3000}),
    row({...base,currencyOriginal:"SAR",amountOriginal:10,paymentMethod:"cash"}),
    row({...base,currencyOriginal:"SAR",amountOriginal:40,trip:"Other"}),
  ];
  const filter = { ...query, trip:"Saudi Arabia", paidIn:"SAR" as const, paymentMethod:"card" as const };
  expect(filterExpenses(rows,filter)).toEqual([rows[0]]);
  expect(answerExpenseQuery(rows,filter)).toContain("6,000 RWF");
  const currencies = { ...query, trip:base.trip, view:"currencies" as const, currency:"SAR" as const };
  expect(queryNeedsExchangeRate(rows,currencies)).toBe(false);
  expect(answerExpenseQuery(rows,currencies)).toContain("25.00 SAR\n• 2.00 USD");
  const methods = answerExpenseQuery(rows, {...query,trip:base.trip,view:"methods"});
  expect(methods).toContain("Card — 9,000 RWF (2)");
  expect(methods).toContain("Cash — 6,000 RWF (1)");
});

it("handles leap months and assigns one category per row, including untagged rows", () => {
  expect(monthQuery("2026-13")).toBeNull();
  const query = monthQuery("2028-02")!;
  expect(query.to).toBe("2028-02-29");
  const summary = answerExpenseQuery([
    row({expenseDate:query.to,tags:["food","groceries"]}),
    row({expenseDate:query.from,tags:[]}),
    row({expenseDate:"2028-03-01",tags:["transport"]}),
  ],query);
  expect(summary).toContain("12,000 RWF");
  expect(summary).toContain("Food — 6,000 RWF (1)");
  expect(summary).toContain("Other — 6,000 RWF (1)");
  expect(summary).not.toMatch(/Groceries|Transport/);
});

it("accepts the actual arrival date and extends one stay without moving its start or overlapping another stay", async () => {
  const store = new MemoryStorage();
  const prefs: Preferences = {trips: []};
  const initial = settingsCommand("/trip", "SAR 2026-12-22 2027-01-10 Saudi Arabia");
  expect(initial).toEqual({action:"start_trip", trip});
  if (typeof initial === "string") throw Error("Invalid trip");
  await applySettings(env, store, prefs, initial, []);
  const longer = settingsCommand("/trip", "SAR 2027-01-16 Saudi Arabia");
  if (typeof longer === "string") throw Error("Invalid extension");
  await applySettings(env, store, prefs, longer, []);
  expect((await getPreferences(store)).trips).toEqual([{...trip,to:"2027-01-16"}]);
  const next: Trip = {name:"Tokyo", currency:"JPY",from:"2027-01-18",to:"2027-01-20"};
  await applySettings(env,store,prefs,{action:"start_trip",trip:next},[]);
  await applySettings(env,store,prefs,{action:"start_trip",trip:{...trip,to:"2027-01-19"}},[]);
  expect((await getPreferences(store)).trips).toEqual([{...trip,to:"2027-01-16"},next]);
  expect(typeof settingsCommand("/trip","SAR 2026-12-24 2027-02-29 Saudi Arabia")).toBe("string");
});

it("keeps a recent search independent of a shorter stay", () => {
  const result = normalizeDecision(decision({intent:"query",items:[],query:{
    ...decision().query, window:"recent", from:trip.from, to:trip.to, currency:"", category:"cinema", view:"lookup",
  }}), "any movies lately?", {trips:[trip]});
  expect(result.query).toMatchObject({from:"2026-11-29",to:"2026-12-28",currency:"SAR",category:"cinema"});
});
