import { receiptIdentity } from "./receipts";
import { todayLocal } from "./calendar";
import { formatMoney, paymentLabels, paymentNote } from "./format";
import { isReportingCurrency, parseCurrency } from "./currency";
import { ratePerUsd } from "./fx";
import type { SheetExpenseRow } from "./sheets";
import type { Currency, ExpenseQuery, FxRates } from "./types";

const normalized = (value: string): string => value.toLowerCase().normalize("NFKD")
  .replace(/\p{Diacritic}/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const includesWords = (haystack: string, needle: string): boolean =>
  (` ${normalized(haystack)} `).includes(` ${normalized(needle)} `);
const CATEGORY_ALIASES: Record<string, string> = {
  transportation: "transport", taxi: "transport", moto: "transport", taxis: "transport",
  medical: "health", healthcare: "health", school: "education", fees: "education",
  grocery: "groceries", gift: "gifts", subscription: "subscriptions",
  "artificial intelligence": "ai",
};
const categoryName = (name: string): string => {
  const tag = normalized(name);
  return Object.hasOwn(CATEGORY_ALIASES, tag) ? CATEGORY_ALIASES[tag]! : tag;
};

export function expenseGroup(row: SheetExpenseRow, view: ExpenseQuery["view"]): string {
  if (view === "methods") return row.paymentMethod ? paymentLabels[row.paymentMethod] : "Unspecified";
  if (view !== "categories") return row.description;
  // The parser puts the primary category first. A new category should work
  // immediately, without a code change or double-counting secondary tags.
  const primary = row.tags[0];
  const category = primary && !/^person:/i.test(primary) ? categoryName(primary) || "other" : "other";
  return category === "ai" ? "AI" : category[0]!.toUpperCase() + category.slice(1);
}

export function filterExpenses(rows: SheetExpenseRow[], query: ExpenseQuery): SheetExpenseRow[] {
  const categories = new Set(query.category ? [query.category, ...(query.alsoMatch ?? [])].map(categoryName) : []);
  return rows.filter(row => {
    if (query.entryIds && (!row.entryId || !query.entryIds.includes(row.entryId))) return false;
    if (query.from && row.expenseDate < query.from) return false;
    if (query.to && row.expenseDate > query.to) return false;
    if (query.paidIn && row.currencyOriginal !== query.paidIn) return false;
    if (query.paymentMethod && row.paymentMethod !== query.paymentMethod) return false;
    if (query.trip && normalized(row.trip ?? "") !== normalized(query.trip)) return false;
    if (categories.size && !row.tags.some(tag => categories.has(categoryName(tag)))) return false;
    if (query.person && !row.tags.some(tag => normalized(tag.replace(/^person:/i, "")) === normalized(query.person)) &&
      !includesWords(row.description, query.person)) return false;
    if (query.search && !includesWords(`${row.description} ${row.tags.join(" ")}`, query.search) &&
        (!row.receiptId || !includesWords(receiptIdentity(row.receiptId).merchant, query.search))) return false;
    return true;
  });
}

const previousPeriodQuery = (query: ExpenseQuery) =>
  ({ ...query, from: query.compareFrom!, to: query.compareTo! });

export function queryNeedsExchangeRate(rows: SheetExpenseRow[], query: ExpenseQuery): boolean {
  if (query.view === "lookup" || query.view === "currencies" || isReportingCurrency(query.currency)) return false;
  const periods = query.compareFrom && query.compareTo ? [query, previousPeriodQuery(query)] : [query];
  return periods.some(period => filterExpenses(rows, period).some(row => row.currencyOriginal !== query.currency));
}

export type ExpenseAmount = Pick<SheetExpenseRow,
  "amountOriginal" | "currencyOriginal" | "amountRwf" | "amountNgn" | "amountUsd" | "originalPerUsd">;

export function rowAmount(row: ExpenseAmount, currency: Currency, fx?: FxRates): number {
  if (row.currencyOriginal === currency) return row.amountOriginal;
  if (currency === "RWF") return row.amountRwf;
  if (currency === "NGN") return row.amountNgn;
  if (currency === "USD") return row.amountUsd;
  const rate = fx && ratePerUsd(currency, fx);
  if (!rate) throw new Error(`No exchange rate available for ${currency}`);
  // Use the original rate when available to avoid converting through rounded USD cents.
  const usd = row.originalPerUsd && row.originalPerUsd > 0 ? row.amountOriginal / row.originalPerUsd : row.amountUsd;
  return usd * rate;
}

/** A readable period, with calendar boundaries still determined by the query. */
export function queryPeriod(query: Pick<ExpenseQuery, "from" | "to">): string {
  const { from, to } = query;
  const day = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-GB", {
    day: "numeric", month: "short", year: "numeric", timeZone: "UTC",
  });
  if (!from && !to) return "across your saved history";
  if (from === to) return from === todayLocal() ? "today" : `on ${day(from)}`;
  if (from && to && from.slice(0, 7) === to.slice(0, 7) && from.endsWith("-01")) {
    const last = new Date(`${to}T12:00:00Z`);
    last.setUTCDate(last.getUTCDate() + 1);
    if (last.getUTCDate() === 1) return `in ${new Date(`${from}T12:00:00Z`).toLocaleDateString("en-GB", {
      month: "long", year: "numeric", timeZone: "UTC",
    })}`;
  }
  return !from ? `up to ${day(to)}` : !to ? `since ${day(from)}` : `from ${day(from)} to ${day(to)}`;
}

/** The model can phrase the answer, but all amounts and periods come from code. */
export function renderQueryTemplate(template: string, facts: Record<string, string>): string | null {
  if (!template || template.length > 500 || !["total", "subject", "period"].every(key => template.includes(`{${key}}`))) return null;
  if (!/\b(?:logged|recorded|saved)\b/i.test(template)) return null;
  const remaining = template.replace(/\{(\w+)\}/g, (token, key: string) => Object.hasOwn(facts, key) ? "" : token);
  if (/[{}\d\p{Sc}]/u.test(remaining) || remaining.match(/\b[A-Z]{3}\b/g)?.some(code => parseCurrency(code)) || /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|hundred|thousand|million)\b/i.test(remaining)) return null;
  if (/\b(?:no expenses|no spending|nothing|never|haven['’]t|didn['’]t)\b/i.test(remaining)) return null;
  return template.replace(/\{(\w+)\}/g, (_token, key: string) => facts[key]!).replace(/\b1 expenses\b/g, "1 expense");
}

function currencyTotals(rows: SheetExpenseRow[], subject: string, period: string): string {
  if (!rows.length) return `I couldn't find any saved expenses ${subject} ${period}.`;
  const totals = new Map<Currency, number>();
  for (const row of rows) {
    totals.set(row.currencyOriginal, (totals.get(row.currencyOriginal) ?? 0) + row.amountOriginal);
  }
  return [`Payments ${subject} ${period}`, ...[...totals].map(([code, amount]) => `• ${formatMoney(amount, code)}`)].join("\n");
}

export function querySubject(query: ExpenseQuery) {
  const category = query.category && (categoryName(query.category) === "ai" ? "AI" : categoryName(query.category));
  const focus = query.search && category ? `${query.search} (${category})` : query.search || category;
  return [
    focus && `on ${focus}`, query.person && `to ${query.person}`,
    query.trip && `for the ${query.trip} trip`, query.paidIn && `paid in ${query.paidIn}`,
    query.paymentMethod && `via ${paymentLabels[query.paymentMethod]}`,
  ].filter(Boolean).join(" ") || "in total";
}

// Reuse this order for numbered follow-ups as well as the displayed entries.
export function listedEntries(matched: SheetExpenseRow[], view: ExpenseQuery["view"]) {
  return [...matched].sort((a, b) => b.expenseDate.localeCompare(a.expenseDate) || b.rowNumber - a.rowNumber)
    .slice(0, view === "lookup" ? 5 : 20);
}

function lookupAnswer(matched: SheetExpenseRow[], query: ExpenseQuery, period: string) {
  const filters = [query.category, query.search, query.person, query.trip, query.paidIn,
    query.paymentMethod && paymentLabels[query.paymentMethod]].filter(Boolean);
  const focus = filters.length ? " for " + filters.join(" · ") : "";
  if (!matched.length) return `I couldn’t find any saved entries${focus} ${period}.`;
  const entries = listedEntries(matched, "lookup");
  const lines = [`Yes, I found ${matched.length} saved ${matched.length === 1 ? "entry" : "entries"}${focus} ${period}.`, ""];
  for (const row of entries) {
    const date = new Date(row.expenseDate + "T12:00:00Z").toLocaleDateString("en-GB", {
      day: "numeric", month: "short", year: "numeric", timeZone: "UTC",
    });
    lines.push(`• ${row.description} — ${formatMoney(row.amountOriginal, row.currencyOriginal)} · ${date} (#${row.rowNumber})`);
  }
  if (matched.length > entries.length) lines.push("", "These are the latest five. Ask me to show more.");
  return lines.join("\n");
}

export function answerExpenseQuery(rows: SheetExpenseRow[], query: ExpenseQuery, template = "", fx?: FxRates): string {
  const matched = filterExpenses(rows, query);
  const subject = querySubject(query);
  const period = queryPeriod(query);
  if (query.view === "lookup") return lookupAnswer(matched, query, period);
  if (query.view === "currencies") {
    const current = currencyTotals(matched, subject, period);
    if (!query.compareFrom || !query.compareTo) return current;
    const previous = previousPeriodQuery(query);
    return [current, currencyTotals(filterExpenses(rows, previous), subject, queryPeriod(previous))].join("\n\n");
  }
  const total = matched.reduce((sum, row) => sum + rowAmount(row, query.currency, fx), 0);
  const converted = matched.some(row => row.currencyOriginal !== query.currency);
  const money = `${converted ? "about " : ""}${formatMoney(total, query.currency)}`;
  const fallback = matched.length
    ? `You've logged ${money} ${subject} ${period}, across ${matched.length} ${matched.length === 1 ? "expense" : "expenses"}.`
    : `I couldn't find any saved expenses ${subject} ${period}.`;
  const answer = matched.length && query.view === "total" && !query.compareFrom
    ? renderQueryTemplate(template, { total: money, subject, period, count: String(matched.length) }) ?? fallback
    : fallback;
  const lines = [answer];
  const rateNote = fx && !isReportingCurrency(query.currency)
    ? `Other currencies are estimated using the ${query.currency} exchange rate for ${fx.fxDate}.`
    : "That uses the exchange rates saved with each expense.";
  if (converted) lines.push(rateNote);
  if (query.compareFrom && query.compareTo) {
    const previous = filterExpenses(rows, previousPeriodQuery(query));
    const previousTotal = previous.reduce((sum, row) => sum + rowAmount(row, query.currency, fx), 0);
    const previousPeriod = queryPeriod({ from: query.compareFrom, to: query.compareTo });
    const previousConverted = previous.some(row => row.currencyOriginal !== query.currency);
    if (!previous.length) {
      lines.push(`I don't have any matching entries ${previousPeriod} to compare against.`);
    } else {
      const difference = total - previousTotal;
      const comparison = `${previousConverted ? "about " : ""}${formatMoney(previousTotal, query.currency)} ${previousPeriod}`;
      if (!matched.length) lines.push(`For comparison, you logged ${comparison}. An empty period doesn't prove you spent nothing.`);
      else lines.push(difference === 0 ? `That's the same as ${comparison}.`
        : `That's ${formatMoney(Math.abs(difference), query.currency)} ${difference > 0 ? "more" : "less"} than ${comparison}.`);
      if (previousConverted && !converted) lines.push(rateNote);
    }
  }
  if (query.view === "list" && matched.length) {
    const sorted = listedEntries(matched, query.view);
    lines.push("", "Here are the entries:");
    for (const row of sorted) {
      lines.push(`• ${row.description} — ${formatMoney(row.amountOriginal, row.currencyOriginal)}${paymentNote(row)} (${row.expenseDate}, #${row.rowNumber})`);
    }
    if (matched.length > 20) lines.push(`Those are the latest 20 of ${matched.length}. Tell me a narrower period to see the rest.`);
  }
  if (["breakdown", "methods", "categories"].includes(query.view) && matched.length) {
    // Each row belongs to exactly one description group; overlapping tags cannot double-count it.
    const groups = new Map<string, { label: string; total: number; count: number }>();
    for (const row of matched) {
      const label = expenseGroup(row, query.view);
      const key = normalized(label);
      const group = groups.get(key) ?? { label, total: 0, count: 0 };
      group.total += rowAmount(row, query.currency, fx); group.count++;
      groups.set(key, group);
    }
    const sorted = [...groups.values()].sort((a, b) => b.total - a.total);
    const limit = query.view === "breakdown" ? 10 : sorted.length;
    const heading = query.view === "categories" ? "By category" : query.view === "methods" ? "By payment method" : "By expense description:";
    lines.push("", heading);
    for (const group of sorted.slice(0, limit)) lines.push(`• ${group.label} — ${formatMoney(group.total, query.currency)} (${group.count})`);
    if (sorted.length > limit) lines.push(`• Other expenses — ${formatMoney(sorted.slice(limit).reduce((sum, group) => sum + group.total, 0), query.currency)}`);
  }
  return lines.join("\n");
}
