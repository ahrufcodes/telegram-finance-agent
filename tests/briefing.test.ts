import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { followUpQuery, followUps, spendingBrief } from "../src/briefing";
import { dailyBrief } from "../src/digests";
import { monthQuery } from "../src/dates";
import { deliverReminders, pendingPayment, reminderAction, scheduleAction, upcoming } from "../src/reminders";
import { sendMessage } from "../src/telegram";
import type { Conversation } from "../src/types";
import { MemoryStorage, row } from "./fixtures";

const env = { TELEGRAM_BOT_TOKEN: "fake", TELEGRAM_ALLOWED_USER_ID: "1" } as Env;
const q = { ...monthQuery("2027-01")!, view: "total", currency: "SAR" } as const;
const purchase = (day: string, amount: number, group: string, description = group) => row({
  expenseDate: day, currencyOriginal: "SAR", amountOriginal: amount, tags: [group, "shopping"], description,
});
const purchases = [
  purchase("2027-01-02", 130, "transport", "Taxi"),
  purchase("2027-01-04", 50, "food", "Lunch"),
  purchase("2027-01-05", 20, "food", "Snack"),
  purchase("2027-01-31", 900, "rent"),
  purchase("2026-12-01", 40, "transport"),
  purchase("2026-12-03", 110, "food"),
  purchase("2026-12-25", 600, "travel"),
];
const now = Date.parse("2027-01-10T17:00:00Z");
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("Telegram briefings", () => {
  it("leads with the logged total, respects period boundaries and explains the largest shift", () => {
    const result = spendingBrief(purchases, q);
    expect(result.text).toBe([
      "You've logged 200.00 SAR this month.", "3 expenses · 1–10 Jan 2027", "",
      "Where it went", "• Transport — 130.00 SAR (1)", "• Food — 70.00 SAR (2)", "",
      "That's 50.00 SAR more than you logged for 1–10 Dec 2026.",
      "Transport rose the most, by 90.00 SAR.",
    ].join("\n"));
    expect(result.bold).toEqual(["200.00 SAR", "Where it went"]);
  });

  it("keeps filters and doesn't imply zero spending when there are no records", () => {
    const focused = spendingBrief(purchases, { ...q, category: "food" });
    expect(focused.text).toContain("70.00 SAR on food");
    expect(focused.text).toContain("Largest expense\nLunch");
    expect(focused.text).toContain("40.00 SAR less");
    expect(focused.text).not.toContain("Transport");
    expect(spendingBrief([], q).text).not.toContain("0.00");
    expect(spendingBrief(purchases.slice(0, 3), q).text).not.toMatch(/more than|less than|matches what/);
  });

  it("labels estimates and avoids unrequested FX errors in the comparison", () => {
    const foreign = row({expenseDate:"2026-12-03", amountUsd: 5});
    const answer = spendingBrief([...purchases, foreign], q);
    expect(answer.text).toContain("200.00 SAR");
    expect(answer.text).not.toContain("more than");
    expect(spendingBrief(purchases, {...q,currency:"USD"}).text).toContain("Conversions use the rates saved");
  });

  it("keeps button context separate from subsequent questions, and expires it", () => {
    const c: Conversation = { history: [], updatedAt: now };
    const first = followUps(c, { ...q, paidIn: "SAR" }, purchases)!.flat();
    const link = first.find(b => b.text === "See expenses")!.callback_data;
    expect(first.map(b => b.text)).toEqual(["See expenses", "View chart", "Compare"]);
    expect(first.every(b => new TextEncoder().encode(b.callback_data).length <= 64)).toBe(true);
    followUps(c, {...q, currency: "RWF", category:"food"}, purchases);
    expect(followUpQuery(c, link)).toMatchObject({ view:"list", currency:"SAR", paidIn:"SAR", category:"" });
    expect(followUpQuery(c, link.replace(":list",":undo"))).toBeUndefined();
    vi.setSystemTime(now + 86400001);
    expect(followUpQuery(c, link)).toBeUndefined();
  });

  it("uses Telegram entities for bold text without interpreting user markup", async () => {
    let payload: Record<string, unknown> = {};
    vi.stubGlobal("fetch", vi.fn(async (_url, opts) => {
      payload = JSON.parse(opts.body);
      return Response.json({ok:true});
    }));
    const prefix = "🧾 <literal> & _a_ ";
    await sendMessage("fake", 1, prefix + "100 SAR", {bold:["100 SAR"]});
    expect(payload.entities).toEqual([{type:"bold",offset:prefix.length,length:7}]);
    expect(payload.text).toEqual(prefix + "100 SAR");
    expect(payload.parse_mode).toBeUndefined();
  });

  it("puts the budget and only the next 24 hours on the daily check-in", async () => {
    const store = new MemoryStorage();
    for (const [date, name] of [["2027-01-11","Pay rent"],["2027-01-12","Renew passport"]]) {
      await scheduleAction(store, {kind:"remind",date,name,time:"09:00",frequency:"monthly"});
    }
    const result = await dailyBrief(env, [row({expenseDate:"2027-01-10"})], {
      budget:{currency:"RWF",amount:10000}, agenda:await upcoming(store),
    });
    expect(result.text).toContain("4,000 RWF left");
    expect(result.text).toContain("Tomorrow, 09:00 · Pay rent");
    expect(result.text).not.toContain("passport");
  });
});

describe("reminder follow-ups", () => {
  const rent = {kind:"remind", name:"Pay rent", date:"2027-01-11", time:"09:00", frequency:"monthly"} as const;
  const due = Date.parse("2027-01-11T07:00:00Z");
  const hour = 3600000;
  function setup() {
    const store = new MemoryStorage();
    const actions: string[][] = [];
    vi.stubGlobal("fetch",vi.fn(async (_url, opts) => {
      const data = JSON.parse(opts.body);
      actions.push(data.reply_markup.inline_keyboard.flat().map((button: { callback_data:string }) => button.callback_data));
      return Response.json({ok:true});
    }));
    return {store, actions};
  }
  it("snoozes once without shifting the next recurring payment and rejects stale buttons", async () => {
    const {store, actions} = setup();
    await scheduleAction(store, rent);
    await deliverReminders(env, store, due);
    const [done, snooze] = actions[0]!;
    expect(await reminderAction(store, snooze!, due)).toContain("10:00 Kigali");
    expect(await reminderAction(store, snooze!, due + 1)).toContain("Already set");
    expect(store.alarm).toBe(due + hour);
    await deliverReminders(env, store, due + hour);
    expect(actions).toHaveLength(2);
    const next = Date.parse("2027-02-11T07:00:00Z");
    expect(store.alarm).toBe(next);
    expect(await reminderAction(store, done!, due + hour)).toContain("Next reminder on 2027-02-11");
    await deliverReminders(env, store, next);
    expect(await reminderAction(store, snooze!, next)).toContain("no longer active");
  });
  it("preserves the due date and cancels a snooze when a subscription is paid or skipped", async () => {
    const {store, actions} = setup();
    await scheduleAction(store, {...rent,kind:"subscribe",price:{amount:50,currency:"SAR"}});
    await deliverReminders(env, store, due);
    const [paid, snooze] = actions[0]!;
    await reminderAction(store, snooze!, due);
    const confirmation = await pendingPayment(store, paid!);
    expect(confirmation?.item.expense_date).toBe("2027-01-11");
    await confirmation!.complete();
    expect(store.alarm).toBe(Date.parse("2027-02-11T07:00:00Z"));
    await deliverReminders(env, store, store.alarm);
    const [newPaid, , skip] = actions.at(-1)!;
    expect(await reminderAction(store, skip!, store.alarm)).toContain("No expense logged");
    expect(await pendingPayment(store, newPaid!)).toBeUndefined();
  });
  it("snoozes a one-off, then retires it when marked done", async () => {
    const {store, actions} = setup();
    await scheduleAction(store, {...rent,frequency:"once"});
    await deliverReminders(env, store, due);
    expect(store.alarm).toBeUndefined();
    await reminderAction(store, actions[0]![1]!, due);
    expect(store.alarm).toBe(due + hour);
    await reminderAction(store, actions[0]![0]!, due);
    expect(store.alarm).toBeUndefined();
    await deliverReminders(env, store, due + hour);
    expect(actions).toHaveLength(1);
  });
});
