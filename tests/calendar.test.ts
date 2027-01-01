import { expect, it, vi, afterEach } from "vitest";
import { homeZone, localZone, todayLocal, tripZone, withCalendar, wallTime } from "../src/calendar";
import { localDayOffset, queryDateHints, startOfLocalWeek } from "../src/dates";
import { scheduleAction, upcoming } from "../src/reminders";
import { dailyBrief } from "../src/digests";
import { MemoryStorage, row, decision, item } from "./fixtures";
import { normalizeDecision } from "../src/parse";
import type { Trip } from "../src/types";

const trip: Trip = { name: "Kenya", currency: "KES", from: "2024-12-20", to: "2025-01-06" };
const instant = Date.parse("2024-12-31T21:15Z");
afterEach(() => vi.useRealTimers());

it("uses the destination calendar across New Year, without leaking to another ledger", async () => {
  const read = (trips: Trip[]) =>
    withCalendar(
      trips,
      async () => {
        await Promise.resolve();
        return [
          todayLocal(),
          localZone(),
          localDayOffset(1),
          startOfLocalWeek(),
          JSON.parse(queryDateHints()).thisYear[0],
        ];
      },
      instant,
    );
  expect(await Promise.all([read([trip]), read([])])).toEqual([
    ["2025-01-01", "Africa/Nairobi", "2024-12-31", "2024-12-30", "2025-01-01"],
    ["2024-12-31", homeZone, "2024-12-30", "2024-12-30", "2024-01-01"],
  ]);
  expect(localZone()).toBe(homeZone);
  expect(tripZone("Japan")).toBe("Asia/Tokyo");
  expect(tripZone("Canada")).toBe(homeZone);
  expect(tripZone("KES")).toBe(homeZone);
});

it("anchors new reminders to their creation zone and displays old ones in local time", async () => {
  const store = new MemoryStorage();
  const req = { kind: "remind", name: "ticket", time: "09:00", date: "2025-01-01", frequency: "once" } as const;
  await scheduleAction(store, req, instant);
  expect(store.alarm).toBe(Date.parse("2025-01-01T07:00Z"));
  await withCalendar(
    [trip],
    async () => {
      expect(await scheduleAction(store, { ...req, name: "cab" }, instant)).toContain("09:00 Nairobi");
      expect(store.alarm).toBe(Date.parse("2025-01-01T06:00Z"));
      const text = await upcoming(store, instant);
      expect(text).toContain("Today, 09:00 · cab");
      expect(text).toContain("Today, 10:00 · ticket");
    },
    instant,
  );
  expect(await scheduleAction(store, { kind: "reminders" }, instant)).toContain("09:00 Nairobi");
});

it("handles a daylight saving gap and fold without a double reminder", () => {
  expect(wallTime("2027-03-14", "02:30", "America/New_York")).toBe(Date.parse("2027-03-14T07:30Z"));
  expect(wallTime("2027-11-07", "01:30", "America/New_York")).toBe(Date.parse("2027-11-07T05:30Z"));
});

it("reports original totals if FX is down, with no partial mixed-currency sum", async () => {
  await withCalendar(
    [trip],
    async () => {
      const convert = vi.fn().mockRejectedValue(Error("offline"));
      const env = { KV: { get: convert } } as unknown as Env;
      const ride = row({ expenseDate: "2025-01-01", currencyOriginal: "KES", amountOriginal: 16 });
      const ticket = row({ expenseDate: "2025-01-01", currencyOriginal: "USD", amountOriginal: 7 });
      const context = { currency: trip.currency, agenda: "" };
      expect((await dailyBrief(env, [ride], context)).text).toContain("16.00 KES");
      expect(convert).not.toHaveBeenCalled();
      const mixed = await dailyBrief(env, [ride, ticket], context);
      expect(mixed.text).toContain("16.00 KES");
      expect(mixed.text).toContain("7.00 USD");
      expect(mixed.text).toContain("couldn't convert");
    },
    instant,
  );
});

it("binds an arrival question to the saved trip and refuses invented date ranges", () => {
  withCalendar(
    [trip],
    () => {
      const request = decision({
        intent: "query",
        query: {
          ...decision().query,
          window: "since_arrival",
          from: "2025-01-01",
          currency: "",
          trip: "Kenya",
        },
      });
      const input = "what have I spent since I arrived?";
      expect(normalizeDecision(request, input, { trips: [trip] }).query).toMatchObject({
        from: trip.from,
        to: "2025-01-01",
        currency: "KES",
      });
      expect(normalizeDecision(request, input, { trips: [] }).intent).toBe("ask");
      const taxi = decision({ items: [{ ...item("taxi", 8, "DEFAULT"), expense_date: todayLocal() }] });
      expect(normalizeDecision(taxi, "taxi 8", { trips: [trip] }).items[0]?.currency).toBe("KES");
    },
    instant,
  );
});

it("computes each stated unit price only once and refuses inconsistent line totals", () => {
  const buy = (amount: number) =>
    normalizeDecision(
      decision({ items: [{ ...item("bottles", amount, "KES"), unit_count: 3, unit_price: 2.25 }] }),
      "3 bottles 2.25 each",
    );
  expect(buy(2.25).items[0]?.amount).toBe(6.75);
  expect(buy(6.75).items[0]?.amount).toBe(6.75);
  expect(buy(7).intent).toBe("ask");
});
