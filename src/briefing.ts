import { monthQuery, startOfKigaliWeek } from "./dates";
import { formatMoney } from "./format";
import { todayInKigali } from "./fx";
import { expenseGroup, filterExpenses, queryNeedsExchangeRate, queryPeriod, querySubject, rowAmount } from "./queries";
import { reportPeriod } from "./reports";
import type { SheetExpenseRow } from "./sheets";
import type { Buttons } from "./telegram";
import type { Conversation, ExpenseQuery, FxRates } from "./types";

export type Briefing = { text: string; bold: string[] };

const displayDate = (date: string) => new Date(date + "T12:00:00Z").toLocaleDateString("en-GB", {
  timeZone: "UTC", day: "numeric", month: "short", year: "numeric",
});

function range(from: string, to: string) {
  if (from === to) return displayDate(from);
  if (from.slice(0, 7) === to.slice(0, 7)) return `${Number(from.slice(-2))}–${displayDate(to)}`;
  return `${displayDate(from)} – ${displayDate(to)}`;
}

// Keep future-dated entries out of a current-period answer and all its follow-ups.
export function throughToday(query: ExpenseQuery, today = todayInKigali()): ExpenseQuery {
  if (query.compareFrom || !query.from || query.from > today || query.to <= today) return query;
  const month = query.from === today.slice(0, 7) + "-01" && query.to === monthQuery(today.slice(0, 7))?.to;
  const week = query.from === startOfKigaliWeek() && Date.parse(query.to) - Date.parse(query.from) === 6 * 86400000;
  if (month || week) {
    return { ...query, to: today };
  }
  return query;
}

function totals(rows: SheetExpenseRow[], query: ExpenseQuery, fx?: FxRates) {
  const groups = new Map<string, { label: string; amount: number; count: number }>();
  let sum = 0;
  let converted = false;
  for (const row of rows) {
    const label = expenseGroup(row, "categories");
    const group = groups.get(label) ?? { label, amount: 0, count: 0 };
    const amount = rowAmount(row, query.currency, fx);
    sum += amount;
    group.amount += amount;
    group.count++;
    converted ||= row.currencyOriginal !== query.currency;
    groups.set(label, group);
  }
  return { sum, converted, groups };
}

export function spendingBrief(rows: SheetExpenseRow[], query: ExpenseQuery, fx?: FxRates, today = todayInKigali()): Briefing {
  const q = throughToday(query, today);
  const matched = filterExpenses(rows, q);
  const subject = querySubject(q);
  const focus = subject === "in total" ? "" : ` ${subject}`;
  const isMonth = q.from === today.slice(0, 7) + "-01" && q.to === today;
  const isToday = q.from === today && q.to === today;
  const isWeek = q.from === startOfKigaliWeek() && q.to === today;
  const period = isMonth && !isToday ? "this month" : isToday ? "today" : isWeek ? "this week" : queryPeriod(q);
  const money = (amount: number) => formatMoney(amount, q.currency);
  if (!matched.length) {
    const next = focus ? "Try a wider search or check the dates." : "If you missed one, send me the amount and what it was for.";
    return { text: `I couldn't find any expenses logged${focus} ${period}.\n\n${next}`, bold: [] };
  }

  const { sum, converted, groups } = totals(matched, q, fx);
  const value = money(sum);
  const bold = [value];
  const count = `${matched.length} ${matched.length === 1 ? "expense" : "expenses"}`;
  const lines = [`You've logged ${converted ? "about " : ""}${value}${focus} ${period}.`,
    (isMonth || isWeek || isToday) ? `${count} · ${range(q.from, q.to)}` : count];

  const sorted = [...groups.values()].sort((a, b) => b.amount - a.amount);
  if (matched.length === 1 && q.view !== "categories") {
    lines.push("", `${matched[0]!.description} · ${displayDate(matched[0]!.expenseDate)}`);
  } else if (sorted.length === 1 && q.view !== "categories") {
    const largest = matched.reduce((a, b) => rowAmount(a, q.currency, fx) >= rowAmount(b, q.currency, fx) ? a : b);
    lines.push("", "Largest expense", `${largest.description} · ${money(rowAmount(largest, q.currency, fx))}`);
    bold.push("Largest expense");
  } else {
    const heading = "Where it went";
    bold.push(heading);
    lines.push("", heading);
    const limit = q.view === "categories" ? sorted.length : 3;
    for (const g of sorted.slice(0, limit)) {
      lines.push(`• ${g.label} — ${money(g.amount)} (${g.count})`);
    }
    if (sorted.length > limit) {
      lines.push(`• Remaining categories — ${money(sorted.slice(limit).reduce((s, g) => s + g.amount, 0))}`);
    }
  }

  let compared = false;
  if (q.from && q.to && !isToday) {
    const { compareFrom, compareTo } = reportPeriod({ ...q, view: "insights" }, today);
    if (compareFrom && compareTo) {
      const priorQuery = { ...q, from: compareFrom, to: compareTo };
      const priorRows = filterExpenses(rows, priorQuery);
      // A missing quote for a previous period must never block the requested total.
      if (priorRows.length && (fx || !queryNeedsExchangeRate(rows, priorQuery))) {
        compared = true;
        const prior = totals(priorRows, priorQuery, fx);
        const delta = sum - prior.sum;
        const qualifier = converted || prior.converted ? "about " : "";
        const previous = range(compareFrom, compareTo);
        const same = money(Math.abs(delta)) === money(0);
        lines.push("", same ? `That matches what you logged for ${previous}.`
          : `That's ${qualifier}${money(Math.abs(delta))} ${delta > 0 ? "more" : "less"} than you logged for ${previous}.`);
        const changes = [...new Set([...groups.keys(), ...prior.groups.keys()])].map(label => ({
          label, delta: (groups.get(label)?.amount ?? 0) - (prior.groups.get(label)?.amount ?? 0),
        })).sort((a, b) => delta > 0 ? b.delta - a.delta : a.delta - b.delta);
        const top = changes[0];
        if (!same && changes.length > 1 && top && top.label !== "Other" && money(Math.abs(top.delta)) !== money(0)) {
          lines.push(`${top.label} ${delta > 0 ? "rose" : "fell"} the most, by ${qualifier}${money(Math.abs(top.delta))}.`);
        }
      }
    }
  }
  const top = sorted[0];
  if (!compared && sorted.length > 1 && top && top.label !== "Other" && sum > 0) {
    const share = Math.round(100 * top.amount / sum);
    if (share >= 35 && share < 100) lines.push("", `${top.label} accounted for ${share}% of what you logged.`);
  }
  if (converted) lines.push("", fx ? `Converted using rates for ${fx.fxDate}.` : "Conversions use the rates saved with each expense.");
  return { text: lines.join("\n"), bold };
}

const views = { list: "See expenses", chart: "View chart", insights: "Compare", categories: "All categories", currencies: "Paid currencies" } as const;
type View = keyof typeof views;

export function followUps(conversation: Conversation, q: ExpenseQuery, rows: SheetExpenseRow[]): Buttons | undefined {
  if (!q.from || !q.to || q.compareFrom || q.view === "currencies") return;
  const matches = filterExpenses(rows, q);
  if (!matches.length) return;
  const id = crypto.randomUUID().slice(0, 12);
  const now = Date.now();
  const recent = conversation.reportLinks?.filter(l => l.expires > now).slice(-11) ?? [];
  const choices: View[] = [];
  const count = new Set(matches.map(r => expenseGroup(r, "categories"))).size;
  if (q.view !== "list") choices.push("list");
  if (q.view !== "chart" && count > 1) choices.push("chart");
  if (q.view === "total" && count > 3) choices.push("categories");
  if (new Set(matches.map(r => r.currencyOriginal)).size > 1) choices.push("currencies");
  const { compareFrom, compareTo } = reportPeriod({ ...q, view: "insights" });
  if (compareFrom && compareTo && filterExpenses(rows, { ...q, from: compareFrom, to: compareTo }).length) choices.push("insights");
  if (!choices.length) return;
  // Keep the comparison dates fixed if an earlier message is opened tomorrow.
  conversation.reportLinks = [...recent, { id, query: q, expires: now + 86400000, compareFrom, compareTo }];
  const buttons = choices.map(view => ({ text: views[view], callback_data: `view:${id}:${view}` }));
  return buttons.length > 3 ? [buttons.slice(0, 2), buttons.slice(2)] : [buttons];
}

export function followUpQuery(conversation: Conversation, action: string): ExpenseQuery | undefined {
  const [, id, view, extra] = action.split(":");
  const link = conversation.reportLinks?.find(l => l.id === id && l.expires > Date.now());
  if (!link || !view || extra !== undefined || !Object.hasOwn(views, view)) return;
  return { ...link.query, view: view as View,
    ...(view === "insights" && { compareFrom: link.compareFrom, compareTo: link.compareTo }) };
}
