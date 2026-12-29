import { afterEach, describe, expect, it, vi } from "vitest";
import { moneyAction, parseFinance, type FinanceRequest } from "../src/finance";
import { monthQuery } from "../src/digests";
import { normalizeDecision } from "../src/parse";
import { deliverReminders, scheduleAction } from "../src/reminders";
import { reportPeriod, spendingReport } from "../src/reports";
import { registerBotMenu } from "../src/telegram";
import { decision, item, MemoryStorage, row } from "./fixtures";

const env = { TELEGRAM_BOT_TOKEN: "fake", TELEGRAM_ALLOWED_USER_ID: "1" } as Env;
const sar = { currency: "SAR", wallet: "cash" };
const moves = (...entries: object[]) => parseFinance(entries)!;
const model = (...entries: object[]) => decision({ intent: "finance", items: [], finance: entries });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("money history", () => {
  it("sets a new balance without replaying old purchases, and preserves unassigned changes", async () => {
    const store = new MemoryStorage();
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const expense = row({ expenseDate: "2099-01-01", paymentMethod: "cash", amountOriginal: 30, currencyOriginal: "SAR" });
    await moneyAction(env, store, [], moves({ ...sar, kind: "balance", amount: 100 }));
    await moneyAction(env, store, [], moves({ ...sar, kind: "income", amount: 400 }));
    await moneyAction(env, store, [], moves({ ...sar, kind: "balance", amount: 200 }));
    const result = await moneyAction(env, store, [
      { ...expense, entryId: "1799999999999-old" }, { ...expense, entryId: "1800000000010-new" },
      { ...expense, entryId: "1800000000011-new", paymentMethod: undefined }, expense,
    ], { kind: "wallets", currency: "SAR" });
    expect(result).toContain("cash · 170.00 SAR");
    expect(result).toContain("unspecified · -30.00 SAR");
    expect(result).toContain("Tracked total 170.00 SAR");
  });

  it("records income by date and currency and reverses one complete batch", async () => {
    const store = new MemoryStorage();
    const run = (req: FinanceRequest) => moneyAction(env, store, [], req);
    await run(moves({ ...sar, kind: "income", name: "Salary", amount: 500, date: "2023-07-01" }));
    await run(moves({ kind: "income", currency: "USD", amount: 60, date: "2023-08-01" },
      { ...sar, kind: "income", amount: 40, date: "2023-08-01" }));
    expect(await run({kind:"earnings"})).toContain("540.00 SAR · 60.00 USD");
    expect(await run({kind:"earnings", to:"2023-07-31"})).not.toContain("USD");
    await run({ kind: "undo_money" });
    expect(await run({ kind: "earnings" })).not.toContain("USD");
    expect(await run({ kind: "earnings" })).toContain("Salary");
  });

  it("handles loans both ways and rejects overpayments without a partial write", async () => {
    const store = new MemoryStorage();
    const run = (req: FinanceRequest) => moneyAction(env, store, [], req);
    const loan = { ...sar, name: "Casey", amount: 200 };
    await run(moves({ ...loan, kind: "lend" }, { ...loan, kind: "borrow", currency: "USD" }));
    await run(moves({ ...loan, kind: "repay", currency: "USD", amount: 150 }));
    const debts = await run({ kind: "debts" });
    expect(debts).toContain("You owe Casey 50.00 USD");
    expect(debts).toContain("Casey owes you 200.00 SAR");
    expect(await run(moves({ ...loan, kind: "collect" }, { ...loan, kind: "collect" }))).toContain("Nothing saved");
    expect(await run({ kind: "debts" })).toEqual(debts);
    await run(moves({ ...loan, kind: "collect", name: "casey" }));
    expect(await run({ kind: "debts" })).toBe("You owe Casey 50.00 USD");
  });

  it("earmarks savings without deducting them from the balance or mixing currencies", async () => {
    const store = new MemoryStorage();
    const run = (req: FinanceRequest) => moneyAction(env, store, [], req);
    const target = { kind: "goal", currency: "USD", amount: 10000, date: "2099-06-01" };
    const parsed = normalizeDecision(model(target), "I want to save $10,000 by June");
    expect(parsed.intent).toBe("finance");
    await run(parsed.finance!);
    await run(moves({ kind: "balance", wallet: "bank", currency: "USD", amount: 4000 }));
    await run(moves({ kind: "save", currency: "USD", amount: 2500 }));
    expect(await run(moves({ kind: "save", currency: "SAR", amount: 5 }))).toContain("Nothing saved");
    expect(await run({ kind: "goals" })).toContain("7,500.00 USD left · target 2099-06-01");
    expect(await run({ kind: "wallets" })).toContain("4,000.00 USD");
  });

  it("rejects incomplete exchanges, impossible dates, invalid precision, hypotheticals and receipt writes", () => {
    const loan = { ...sar, kind: "lend", name: "Casey", amount: 30 };
    expect(parseFinance([{...loan, kind:"exchange", other_currency:"USD"}])).toBeNull();
    expect(parseFinance([{...loan, date:"2024-02-30"}])).toBeNull();
    expect(parseFinance([{...loan, amount: 4.123}])).toBeNull();
    expect(parseFinance([{...loan, currency:"ZZZ"}])).toBeNull();
    for (const text of ["If I lent Casey 30 SAR", "I didn't lend Casey 30 SAR", "Did I lend Casey 30 SAR?"]) {
      expect(normalizeDecision(model(loan), text).intent).toBe("ask");
    }
    expect(normalizeDecision(model(loan), "I lent Casey 30 SAR", {receipt:true}).intent).toBe("ask");
    expect(normalizeDecision(decision(), "I exchanged $100 for 374 SAR").intent).toBe("ask");
    expect(normalizeDecision(model({kind:"debts"}), "What do I owe?").intent).toBe("finance");
  });

  it("rounds only the personal share using each currency's precision", () => {
    for (const [currency, expected] of [["SAR", 33.33], ["RWF", 33], ["KWD", 33.333]] as const) {
      const parsed = normalizeDecision(decision({items:[{...item("Dinner", 100, currency), split_count:3}]}), "dinner split three ways");
      expect(parsed.items[0]?.amount).toBe(expected);
      expect(parsed.items[0]?.split?.total).toBe(100);
    }
    expect(normalizeDecision(decision({items:[{...item(),split_count:1.5}]}), "split it").intent).toBe("ask");
  });
});

describe("scheduling", () => {
  const start = Date.parse("2028-01-01T00:00:00Z");
  const request = moves({kind:"remind", name:"Pay rent", date:"2028-01-31", frequency:"monthly"});
  it("preserves the original day through February, deduplicates and cancels", async () => {
    const store = new MemoryStorage();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ok:true})));
    await scheduleAction(store, request, start);
    expect(await scheduleAction(store, request, start)).toContain("Already scheduled");
    expect(store.alarm).toBe(Date.parse("2028-01-31T07:00:00Z"));
    await deliverReminders(env, store, store.alarm);
    expect(store.alarm).toBe(Date.parse("2028-02-29T07:00:00Z"));
    await deliverReminders(env, store, store.alarm);
    expect(store.alarm).toBe(Date.parse("2028-03-31T07:00:00Z"));
    expect(fetch).toHaveBeenCalledTimes(2);
    await scheduleAction(store, {kind:"stop", name:"pay rent"}, start);
    expect(store.alarm).toBeUndefined();
  });

  it("retries a failed Telegram send and clears a one-time alert after delivery", async () => {
    const store = new MemoryStorage();
    const send = vi.fn().mockRejectedValueOnce(Error("offline")).mockResolvedValueOnce(Response.json({ok:true}));
    vi.stubGlobal("fetch", send);
    await scheduleAction(store, moves({ kind: "remind", name: "Rent", date: "2028-01-02", time: "16:15" }), start);
    const first = Date.parse("2028-01-02T14:15:00Z");
    expect(store.alarm).toBe(first);
    await deliverReminders(env, store, first);
    expect(store.alarm).toBe(first + 300000);
    await deliverReminders(env, store, store.alarm);
    expect(store.alarm).toBeUndefined();
  });

  it("enables callbacks only on the existing webhook without discarding queued messages", async () => {
    const url = "https://example.org/telegram";
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (path: string, options?: RequestInit) => {
      if (path.endsWith("/setWebhook")) calls.push(options!.body as string);
      return Response.json({ ok: true, result: { url, allowed_updates:["message"], max_connections:1 } });
    }));
    await expect(registerBotMenu("fake", { url: url + "x", secret:"fake" })).rejects.toThrow();
    expect(calls).toHaveLength(0);
    await registerBotMenu("fake", {url, secret:"fake"});
    expect(JSON.parse(calls[0]!)).toMatchObject({url, allowed_updates:["message","callback_query"], drop_pending_updates:false});
  });
});

describe("spending comparisons", () => {
  it("compares the same elapsed dates across years and counts each row only once", () => {
    const q = reportPeriod({ ...monthQuery("2026-01")!, view: "insights" }, "2026-01-08");
    expect(q).toMatchObject({to:"2026-01-08", compareFrom:"2025-12-01", compareTo:"2025-12-08"});
    const rows = [row({ expenseDate:"2026-01-07", tags:["food","shopping"] }),
      row({expenseDate:"2025-12-08", amountOriginal:4000, amountRwf:4000, tags:["transport"]}), row({expenseDate:"2025-12-15"})];
    const result = spendingReport(rows, q).text;
    expect(result).toContain("2,000 RWF more (50%)");
    expect(result).toContain("Food · +6,000 RWF");
    expect(result).toContain("Transport · −4,000 RWF");
    expect(result).not.toContain("Shopping");
    expect(spendingReport(rows.slice(0,1), q).text).toContain("No spending recorded");
  });
});
