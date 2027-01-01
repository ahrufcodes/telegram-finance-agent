import { todayLocal } from "./calendar";
import { monthQuery } from "./dates";
import { formatMoney } from "./format";
import { expenseGroup, filterExpenses, queryPeriod, rowAmount } from "./queries";
import type { SheetExpenseRow } from "./sheets";
import type { Currency, ExpenseQuery, FxRates } from "./types";

export type Chart = { period: string; currency: Currency; total: number; categories: [string, number][] };
const day = 86_400_000;
const iso = (at: number) => new Date(at).toISOString().slice(0, 10);

export function reportPeriod(query: ExpenseQuery, today = todayLocal()): ExpenseQuery {
  const current = monthQuery(today.slice(0, 7))!;
  const q = { ...query };
  if (!q.from && !q.to) { q.from = current.from; q.to = current.to; }
  if (q.view !== "insights" || q.compareFrom || !q.from || !q.to) return q;
  const start = Date.parse(q.from);
  const last = iso(start - day);
  if (q.from.endsWith("-01") && (q.to === monthQuery(q.from.slice(0, 7))?.to ||
    (q.from === current.from && q.to === today))) {
    q.compareFrom = last.slice(0, 7) + "-01";
    q.compareTo = last;
    if (q.from === current.from && today < current.to) {
      q.to = today;
      q.compareTo = last.slice(0, 8) + (today.slice(-2) < last.slice(-2) ? today.slice(-2) : last.slice(-2));
    }
  } else {
    q.compareFrom = iso(start - (Date.parse(q.to) - start) - day);
    q.compareTo = last;
  }
  return q;
}

export function spendingReport(rows: SheetExpenseRow[], q: ExpenseQuery, fx?: FxRates): { text: string; chart?: Chart } {
  const money = (n: number) => formatMoney(n, q.currency);
  const group = (period: ExpenseQuery) => {
    const amounts = new Map<string, number>();
    let total = 0;
    for (const row of filterExpenses(rows, period)) {
      const category = expenseGroup(row, "categories");
      const amount = rowAmount(row, q.currency, fx);
      total += amount;
      amounts.set(category, (amounts.get(category) ?? 0) + amount);
    }
    return { amounts, total };
  };
  const { amounts, total } = group(q);
  const period = queryPeriod(q);
  const filters = [q.trip, q.category, q.person, q.search, q.paymentMethod, q.paidIn].filter(Boolean).join(" · ");
  const lines = [filters, `Logged ${period} · ${money(total)}`].filter(Boolean);
  if (!amounts.size) return { text: `No expenses logged ${period}${filters ? " · " + filters : ""}.` };
  if (q.view === "chart") {
    const categories = [...amounts].sort((a, b) => b[1] - a[1]);
    for (const [name, n] of categories) lines.push(`${name} · ${money(n)} · ${total ? Math.round(n / total * 100) : 0}%`);
    return { text: lines.join("\n"), chart: { period, currency: q.currency, total, categories } };
  }
  if (!q.compareFrom || !q.compareTo) return { text: "Which two periods should I compare?" };
  const previous = { ...q, from: q.compareFrom, to: q.compareTo };
  const prior = group(previous);
  if (!prior.amounts.size || !prior.total) {
    return { text: [...lines, `No spending recorded ${queryPeriod(previous)} to compare against.`].join("\n") };
  }
  const delta = total - prior.total;
  lines.push(`Logged ${queryPeriod(previous)} · ${money(prior.total)}`,
    Math.abs(delta) < 1e-8 ? "Total unchanged." :
      `${money(Math.abs(delta))} ${delta > 0 ? "more" : "less"} (${Number(Math.abs(delta / prior.total * 100).toFixed(1))}%)`);
  const names = new Set([...amounts.keys(), ...prior.amounts.keys()]);
  const changes = [...names].map(name => ({ name, change: (amounts.get(name) ?? 0) - (prior.amounts.get(name) ?? 0) }))
    .filter(c => Math.abs(c.change) > 1e-8).sort((a, b) => Math.abs(b.change) - Math.abs(a.change));
  if (changes.length) lines.push("", "Biggest category changes");
  for (const { name, change } of changes.slice(0, 5)) {
    lines.push(`${name} · ${change > 0 ? "+" : "−"}${money(Math.abs(change))}`);
  }
  return { text: lines.join("\n") };
}
