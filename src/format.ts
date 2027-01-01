import { todayLocal } from "./calendar";
import type { ConvertedRow, Currency, ExpenseDetails, PaymentMethod } from "./types";

export const paymentLabels: Record<PaymentMethod, string> = {
  cash: "Cash", card: "Card", momo: "MoMo", transfer: "Bank transfer",
};

export function paymentNote(row: ExpenseDetails & { currencyOriginal: Currency }): string {
  const split = row.split && `your share of ${formatMoney(row.split.total, row.currencyOriginal)} ÷ ${row.split.count}`;
  const details = [row.paymentMethod && paymentLabels[row.paymentMethod], row.trip, split,
    row.split?.frontedFor && `fronted for ${row.split.frontedFor}`].filter(Boolean);
  return details.length ? ` · ${details.join(" · ")}` : "";
}

const dateNote = (date: string): string => date === todayLocal() ? "" : ` on ${
  new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", {
    day: "numeric", month: "short", year: "numeric", timeZone: "UTC",
  })}`;

export const formatLogged = (row: ConvertedRow): string =>
  `Saved ${row.description} — ${formatMoney(row.amountOriginal, row.currencyOriginal)}${paymentNote(row)}${dateNote(row.expenseDate)}.`;

export const formatUpdated = (row: ConvertedRow): string =>
  `Updated it: ${row.description} — ${formatMoney(row.amountOriginal, row.currencyOriginal)}${paymentNote(row)}${dateNote(row.expenseDate)}.`;

/** Compact multi-item reply so receipt dumps fit in one Telegram message. */
export const formatLoggedMany = (rows: ConvertedRow[]): string => {
  const date = rows.every(row => row.expenseDate === rows[0]?.expenseDate) ? rows[0]?.expenseDate : undefined;
  const totals = new Map<ConvertedRow["currencyOriginal"], number>();
  for (const row of rows) totals.set(row.currencyOriginal, (totals.get(row.currencyOriginal) ?? 0) + row.amountOriginal);
  const lines = rows.map(
    (row) => `• ${row.description} — ${formatMoney(row.amountOriginal, row.currencyOriginal)}${paymentNote(row)}${date ? "" : " · " + row.expenseDate}`,
  );
  const header = `Saved ${rows.length} expenses${date ? ` (${date})` : ""}.`;
  const footer = `Totals paid: ${[...totals].map(([currency, total]) => formatMoney(total, currency)).join(" · ")}`;
  const body = [header, "", ...lines, "", footer].join("\n");
  // Telegram hard limit 4096; keep a safety margin.
  if (body.length <= 3900) {
    return body;
  }
  const kept = lines.slice(0, 20);
  const omitted = lines.length - kept.length;
  return [
    header,
    "",
    ...kept,
    omitted > 0 ? `…and ${omitted} more` : "",
    "",
    footer,
  ]
    .filter(Boolean)
    .join("\n");
};

export const formatToday = (input: {
  date: string;
  count: number;
  rwf: number;
  ngn: number;
  usd: number;
}): string => {
  if (input.count === 0) {
    return `Nothing logged for ${input.date} yet.`;
  }

  return [
    `Today (${input.date}) — ${input.count} ${input.count === 1 ? "expense" : "expenses"}`,
    formatMoney(input.rwf, "RWF"),
    formatMoney(input.ngn, "NGN"),
    formatMoney(input.usd, "USD"),
  ].join("\n");
};

export const formatMoney = (amount: number, currency: Currency): string =>
  new Intl.NumberFormat("en-US", { style: "currency", currency, currencyDisplay: "code" })
    .formatToParts(amount)
    .filter(part => part.type !== "literal" && part.type !== "currency")
    .map(part => part.value).join("") + ` ${currency}`;
