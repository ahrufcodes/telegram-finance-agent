import type { SheetExpenseRow } from "../src/sheets";
import type { ConversationStorage } from "../src/session";
export const row = (overrides: Partial<SheetExpenseRow> = {}): SheetExpenseRow => ({
  rowNumber: 2, logged: "1 Oct 2026", expenseDate: "2026-10-01", description: "dinner",
  tags: ["food"], currencyOriginal: "RWF", amountOriginal: 6000,
  amountRwf: 6000, amountNgn: 6400, amountUsd: 4,
  rwfPerUsd: 1500, ngnPerUsd: 1600, rateSource: "test", rateDate: "2026-10-01", rawText: "dinner 6000",
  ...overrides,
});
export const item = (description = "bread", amount = 2000, currency = "RWF") => ({
  description, amount, currency, tags: [description === "bread" ? "food" : description],
  expense_date: "2026-10-01", recipient: "", payment_method: "", trip: "", split_count: 0, fronted_for: "",
});
export const decision = (overrides: Record<string, unknown> = {}) => ({
  intent: "log", finance: [], items: [item()], edit: { amount: 0, currency: "", description: "", tags: [], expense_date: "", payment_method: "", trip: "" },
  settings: { action: "", name: "", from: "", to: "", currency: "", amount: 0 }, continues_receipt: "",
  target_row: 0, people: [], query: { from: "", to: "", category: "", person: "", search: "", currency: "RWF", view: "total" },
  confidence: "high", reply: "", clarification_for: "log", query_context: "new", ...overrides,
});
export class MemoryStorage implements ConversationStorage {
  values = new Map<string, unknown>();
  alarm?: number;
  async setAlarm(time: number) { this.alarm = time; }
  async delete(key: string) { return this.values.delete(key); }
  async deleteAlarm() { this.alarm = undefined; }
  async list<T>({prefix}: {prefix: string}) {
    const entries = [...this.values.entries()].filter(([key]) => key.startsWith(prefix));
    return structuredClone(new Map(entries)) as Map<string, T>;
  }
  async get<T>(key: string): Promise<T | undefined> { return structuredClone(this.values.get(key)) as T | undefined; }
  async put<T>(key: string, value: T): Promise<void> { this.values.set(key, structuredClone(value)); }
}
