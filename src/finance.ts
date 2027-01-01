import { todayLocal } from "./calendar";
import { parseCurrency, type Currency } from "./currency";
import { isIsoDate } from "./dates";
import { formatMoney } from "./format";
import { getDailyFx, ratePerUsd } from "./fx";
import type { ConversationStorage } from "./session";
import type { SheetExpenseRow } from "./sheets";
import type { PaymentMethod } from "./types";

export const REPORTS = ["wallets", "earnings", "debts", "goals", "subscriptions", "reminders"] as const;
export const MOVES = ["balance", "income", "exchange", "lend", "borrow", "repay", "collect", "goal", "save"] as const;
export const FREQUENCIES = ["once", "daily", "weekly", "monthly", "yearly"] as const;
export type Frequency = typeof FREQUENCIES[number];
export type ScheduleRequest = {
  kind: "subscribe" | "remind"; name: string; date: string; time: string; frequency: Frequency;
  price?: { amount: number; currency: Currency; method?: PaymentMethod };
};
type Wallet = "cash" | "bank" | "momo" | "";
type Movement = {
  kind: typeof MOVES[number]; name: string; amount: number; currency: Currency;
  wallet: Wallet; date: string; destination?: { amount: number; currency: Currency; wallet: Wallet };
};
export type FinanceRequest =
  | { kind: typeof REPORTS[number]; from?: string; to?: string; currency?: Currency }
  | { kind: "moves"; moves: Movement[] }
  | { kind: "stop"; name: string }
  | { kind: "undo_money" }
  | ScheduleRequest;

const walletOf = (value?: PaymentMethod): Wallet => value === "card" || value === "transfer" ? "bank" : value ?? "";
const scale = (currency: Currency) => 10 ** (new Intl.NumberFormat("en", { style: "currency", currency })
  .resolvedOptions().maximumFractionDigits ?? 2);
export const splitShare = (total: number, count: number, currency: Currency) => {
  const factor = scale(currency);
  return Math.round(Math.round(total * factor) / count) / factor;
};
function validMoney(n: unknown, currency: Currency): n is number {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return false;
  const minor = n * scale(currency);
  return Number.isSafeInteger(Math.round(minor)) && Math.abs(Math.round(minor) - minor) < 0.00001;
}
const label = (s: unknown) => typeof s === "string" ? s.trim().replace(/\s+/g, " ") : "";
const keyOf = (s: string) => label(s).toLowerCase();

export function parseFinance(value: unknown, today = todayLocal()): FinanceRequest | null {
  if (!Array.isArray(value) || !value.length || value.length > 20) return null;
  const moves: Movement[] = [];
  for (const data of value) {
    if (!data || typeof data !== "object") return null;
    const { kind, amount } = data;
    const name = label(data.name);
    const date = label(data.date);
    const currency = parseCurrency(data.currency);
    if (name.length > 80 || (date && !isIsoDate(date)) || (data.currency && !currency)) return null;
    if (value.length === 1 && REPORTS.includes(kind)) {
      const from = label(data.from), to = label(data.to);
      if ((from && !isIsoDate(from)) || (to && !isIsoDate(to)) || (from && to && from > to)) return null;
      return { kind, from, to, currency: currency ?? undefined };
    }
    const wallet = data.wallet || "";
    if (!["cash", "bank", "momo", ""].includes(wallet)) return null;
    if (value.length === 1 && name && kind === "stop") return { kind, name };
    if (value.length === 1 && name && date && (kind === "remind" || kind === "subscribe")) {
      const time = data.time || "09:00";
      const frequency = data.frequency || (kind === "subscribe" ? "monthly" : "once");
      if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) || !FREQUENCIES.includes(frequency)) return null;
      if (kind === "remind") return { kind, name, date, time, frequency };
      if (!currency || !validMoney(amount, currency) || !amount || frequency === "once") return null;
      return { kind, name, date, time, frequency, price: { amount, currency, method: wallet === "bank" ? "card" : wallet || undefined } };
    }
    if (!MOVES.includes(kind) || !currency || !validMoney(amount, currency) || (!amount && kind !== "balance")) return null;
    if (kind === "balance" && (!wallet || (date && date !== today) ||
      moves.some(m => m.kind === "balance" && m.wallet === wallet && m.currency === currency))) return null;
    if (kind !== "goal" && date && date > today) return null;
    if (!name && !["income", "exchange", "balance", "goal", "save"].includes(kind)) return null;
    const move: Movement = { kind, name: name || (kind === "income" ? "Income" : "Savings"),
      wallet, amount, currency, date: kind === "goal" ? date : date || today };
    if (kind === "exchange") {
      const other = parseCurrency(data.other_currency);
      const wallet = data.other_wallet || "";
      if (!other || other === currency || !validMoney(data.other_amount, other) || !data.other_amount ||
        !["cash", "bank", "momo", ""].includes(wallet)) return null;
      move.destination = { currency: other, wallet, amount: data.other_amount };
    }
    moves.push(move);
  }
  return { kind: "moves", moves };
}

type Batch = { at: number; moves: Movement[] };
type Account = { name: string; currency: Currency; amount: number };
type Balance = Account & { since?: number; date?: string };
type Goal = Account & { target: number; date: string };
type Expense = Pick<SheetExpenseRow, "split" | "amountOriginal" | "currencyOriginal" | "entryId" | "paymentMethod" | "expenseDate">;

function project(batches: Batch[], rows: Expense[]) {
  const balances = new Map<string, Balance>();
  const debts = new Map<string, Account>();
  const goals = new Map<string, Goal>();
  const wallet = (name: Wallet, currency: Currency) => {
    const key = currency + name;
    if (!balances.has(key)) balances.set(key, { name: name || "unspecified", currency, amount: 0 });
    return balances.get(key)!;
  };
  const debt = (name: string, currency: Currency) => {
    const key = currency + keyOf(name);
    if (!debts.has(key)) debts.set(key, { name, currency, amount: 0 });
    return debts.get(key)!;
  };
  for (const row of rows) {
    if (row.split?.frontedFor) debt(row.split.frontedFor, row.currencyOriginal).amount += row.split.total - row.amountOriginal;
  }
  function apply(move: Movement, at: number, validate: boolean): string {
    const { kind, amount, currency, name, date, destination } = move;
    const money = formatMoney(amount, currency);
    if (kind === "goal" || kind === "save") {
      const id = currency + keyOf(name);
      const g = goals.get(id);
      if (kind === "goal") {
        goals.set(id, { name, currency, amount: g?.amount ?? 0, target: amount, date });
        return `Goal · ${name} · ${money}${date ? " by " + date : ""}`;
      }
      if (!g) return "";
      g.amount += amount;
      return `${name} · set aside ${money} · ${formatMoney(g.amount, currency)} of ${formatMoney(g.target, currency)}`;
    }
    const account = wallet(move.wallet, currency);
    if (kind === "balance") {
      Object.assign(account, { amount, since: at, date });
      return `${move.wallet} balance · ${money}`;
    }
    const change = (account: Balance, delta: number) => {
      if (!account.date || date >= account.date) account.amount += delta;
    };
    if (kind === "exchange") {
      if (!destination) return "";
      change(account, -amount);
      change(wallet(destination.wallet, destination.currency), destination.amount);
      return `Exchanged ${money} → ${formatMoney(destination.amount, destination.currency)} · 1 ${currency} = ${+(destination.amount / amount).toFixed(6)} ${destination.currency}`;
    }
    if (kind === "income") {
      change(account, amount);
      return `Received ${money} · ${name} · ${account.name}`;
    }
    const loan = debt(name, currency);
    if (validate && ((kind === "collect" && loan.amount + 1e-8 < amount) ||
      (kind === "repay" && -loan.amount + 1e-8 < amount))) return "";
    const out = kind === "lend" || kind === "repay";
    change(account, out ? -amount : amount);
    loan.amount += out ? amount : -amount;
    const verb = { lend: "Lent", borrow: "Borrowed", repay: "Repaid", collect: "Collected" }[kind];
    return `${verb} ${money} · ${name} · ${debtLine(loan)}`;
  }
  for (const { at, moves } of batches) for (const move of moves) apply(move, at, false);
  // Snapshot balances already include earlier purchases. Replay only subsequent entries,
  // using the persisted ID so edits and undo automatically affect the right wallet.
  for (const row of rows) {
    const at = Number(row.entryId?.split("-")[0]);
    if (!at) continue;
    const account = wallet(walletOf(row.paymentMethod), row.currencyOriginal);
    if (account.since && (at <= account.since || row.expenseDate < account.date!)) continue;
    account.amount -= row.split?.frontedFor ? row.split.total : row.amountOriginal;
  }
  return { balances, debts, goals, apply };
}

function debtLine({ name, currency, amount }: Account) {
  if (Math.abs(amount) < 1e-8) return "Settled";
  return `${amount > 0 ? name + " owes you" : "You owe " + name} ${formatMoney(Math.abs(amount), currency)}`;
}
async function walletReport(env: Env, accounts: Balance[], target: Currency) {
  if (!accounts.length) return "Start with “I have 2,000 SAR cash and 500 USD in my bank.”";
  const known = accounts.filter(a => a.since);
  const line = (a: Account) => `• ${a.name} · ${formatMoney(a.amount, a.currency)}`;
  const lines = known.length ? ["Wallet balances", ...known.map(line)] : [];
  if (known.length) {
    const fx = known.every(a => a.currency === target) ? undefined : await getDailyFx(env.KV).catch(() => undefined);
    const rate = (c: Currency) => c === target ? 1 : fx && ratePerUsd(target, fx) && ratePerUsd(c, fx)
      ? ratePerUsd(target, fx)! / ratePerUsd(c, fx)! : undefined;
    if (known.every(a => rate(a.currency))) {
      const total = known.reduce((sum, a) => sum + a.amount * rate(a.currency)!, 0);
      lines.push(`Tracked total${fx ? " ≈" : ""} ${formatMoney(total, target)}${fx ? " · rates " + fx.fxDate : ""}`);
    } else lines.push("Combined total unavailable. A currency quote is missing.");
  }
  const unknown = accounts.filter(a => !a.since && Math.abs(a.amount) > 1e-8);
  if (unknown.length) lines.push("Changes excluded from the total (wallet or starting balance missing)", ...unknown.map(line));
  return lines.join("\n") || "No opening balances yet.";
}

// Reject an edit or deletion that would turn an already collected share into
// fictitious debt. A repayment can be reversed separately via /undo_money.
export async function splitChangeAllowed(
  storage: ConversationStorage, rows: SheetExpenseRow[], target: SheetExpenseRow, replacement?: Expense,
) {
  const name = target.split?.frontedFor;
  if (!name) return true;
  const key = target.currencyOriginal + keyOf(name);
  const batches = [...(await storage.list<Batch>({ prefix: "money:" })).values()];
  const remaining: Expense[] = rows.filter(r => r.rowNumber !== target.rowNumber);
  if (replacement) remaining.push(replacement);
  const before = project(batches, rows).debts.get(key)?.amount ?? 0;
  const after = project(batches, remaining).debts.get(key)?.amount ?? 0;
  return after >= Math.min(0, before) - 1e-8 || !batches.some(b => b.moves.some(m =>
    m.kind === "collect" && m.currency === target.currencyOriginal && keyOf(name) === keyOf(m.name)));
}

export async function moneyAction(env: Env, storage: ConversationStorage, rows: Expense[], request: FinanceRequest): Promise<string> {
  const entries = await storage.list<Batch>({ prefix: "money:" });
  const batches = [...entries.values()].filter(b => b.moves.length);
  const state = project(batches, rows);
  switch (request.kind) {
    case "undo_money": {
      const last = batches.at(-1);
      if (!last) return "No money entries to undo.";
      await storage.put(`money:${last.at}`, { ...last, moves: [] });
      return "Undid " + last.moves.map(m => `${m.kind} · ${formatMoney(m.amount, m.currency)}`).join(", ") + ".";
    }
    case "moves": {
      const at = Math.max(Date.now(), (batches.at(-1)?.at ?? 0) + 1);
      const result = [];
      for (const move of request.moves) {
        const line = state.apply(move, at, true);
        if (!line) return move.kind === "save" ? "Which existing goal and currency? Check /goals. Nothing saved."
          : "That repayment doesn't match the outstanding amount and currency. Check /debts. Nothing saved.";
        result.push(line);
      }
      await storage.put(`money:${at}`, { at, moves: request.moves });
      if (request.moves.some(m => m.kind !== "goal" && m.kind !== "save" && (!m.wallet || (m.destination && !m.destination.wallet)))) {
        result.push("Unspecified wallet changes are listed separately in /wallets.");
      }
      return result.join("\n");
    }
    case "wallets": return walletReport(env, [...state.balances.values()], request.currency ?? "USD");
    case "debts": return [...state.debts.values()].filter(d => Math.abs(d.amount) > 1e-8).map(debtLine).join("\n") || "No outstanding debts.";
    case "goals": return [...state.goals.values()].map(g => {
      const remaining = Math.max(0, g.target - g.amount);
      const progress = Math.floor(100 * g.amount / g.target);
      return `${g.name} · ${formatMoney(g.amount, g.currency)} of ${formatMoney(g.target, g.currency)} (${progress}%)\n${remaining ? formatMoney(remaining, g.currency) + " left" : "Goal reached"}${g.date ? " · target " + g.date : ""}`;
    }).join("\n\n") || 'Try “I want to save $10,000 for travel by June.”';
    case "earnings": {
      const totals = new Map<Currency, number>();
      const items = batches.flatMap(b => b.moves).filter(m => m.kind === "income" &&
        (!request.from || m.date >= request.from) && (!request.to || m.date <= request.to));
      for (const m of items) totals.set(m.currency, m.amount + (totals.get(m.currency) ?? 0));
      if (!items.length) return "No income recorded for this period.";
      return [`Income · ${[...totals].map(([c, n]) => formatMoney(n, c)).join(" · ")}`,
        ...items.slice(-10).reverse().map(m => `${m.date} · ${m.name} · ${formatMoney(m.amount, m.currency)}`)].join("\n");
    }
    default: throw Error("Expected a money request");
  }
}
