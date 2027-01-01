import { afterEach, expect, it, vi } from "vitest";
import { runScheduledDigests } from "../src/digests";
import { row } from "./fixtures";

vi.mock("../src/sheets", () => ({
  listExpenseRows: vi.fn(async () => [
    row({expenseDate:"2026-12-31", tags:["food", "groceries"]}),
    row({expenseDate:"2027-01-01", tags:["rent"]}),
  ]),
}));
vi.mock("../src/telegram", () => ({ sendMessage: vi.fn(async () => true) }));
import { sendMessage } from "../src/telegram";

afterEach(() => vi.useRealTimers());

it("sends the previous month's category totals once at the first nightly check-in of the year", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2027-01-01T19:05:00Z"));
  const store = new Map([["digest:daily:2027-01-01","1"]]);
  const env = {
    TELEGRAM_ALLOWED_USER_ID:"1", TELEGRAM_BOT_TOKEN:"test",
    LEDGER:{getByName:()=>({checkInContext:async()=>({trips:[],currency:"RWF",agenda:""})})},
    KV:{get:async (key:string) => store.get(key), put: async (key:string, value:string) => store.set(key,value)},
  } as unknown as Env;
  await runScheduledDigests(env);
  await runScheduledDigests(env);
  expect(sendMessage).toHaveBeenCalledOnce();
  const message = vi.mocked(sendMessage).mock.calls[0]![2];
  expect(message).toContain("December 2026");
  expect(message).toContain("Food — 6,000 RWF (1)");
  expect(message).not.toContain("Rent");
});
