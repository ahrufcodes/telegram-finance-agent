import { calendarDate, localNow, todayLocal, tripZone, zoneLabel } from "./calendar";
import { isReportingCurrency, parseCurrency } from "./currency";
import { isIsoDate, localDayOffset } from "./dates";
import { formatMoney } from "./format";
import { getDailyFx, ratePerUsd } from "./fx";
import { rowAmount, type ExpenseAmount } from "./queries";
import type { ConversationStorage } from "./session";
import type { ConvertedRow, DailyBudget, FxRates, Preferences, SettingAction, Trip } from "./types";

// One owner and one spreadsheet per ledger. Preferences outlive the chat history.
const SETTINGS_KEY = "preferences";
export async function getPreferences(storage: ConversationStorage): Promise<Preferences> {
  return await storage.get<Preferences>(SETTINGS_KEY) ?? { trips: [] };
}

export function tripOn(trips: Trip[], date: string): Trip | undefined {
  return trips.find(trip => trip.from <= date && date <= trip.to);
}

const tripHelp = "Use /trip SAR YYYY-MM-DD Saudi Arabia with your currency, last day and destination. You can add your arrival date before the last day. /trip off ends the trip.";
const budgetHelp = "Try /budget 150 SAR or /budget off.";

export function settingsCommand(command: string, args: string): SettingAction | string {
  if (command === "/trip") {
    if (!args) return { action: "show_trip" };
    if (/^(?:off|end)$/i.test(args)) return { action: "end_trip" };
    const [code, first, ...words] = args.split(/\s+/);
    const twoDates = /^\d{4}-\d{2}-\d{2}$/.test(words[0] ?? "");
    const to = twoDates ? words.shift() : first;
    const currency = parseCurrency(code);
    const name = words.join(" ");
    const from = twoDates ? first : calendarDate(localNow(), tripZone(name));
    if (!currency || !isIsoDate(from) || !isIsoDate(to) || !name || from > to) return tripHelp;
    return { action: "start_trip", trip: { name, currency, from, to } };
  }
  if (!args) return { action: "show_budget" };
  if (/^off$/i.test(args)) return { action: "clear_budget" };
  const match = args.match(/^([0-9]+(?:\.[0-9]+)?)\s+([a-z]{3})$/i);
  const currency = parseCurrency(match?.[2]);
  if (!match || !currency) return budgetHelp;
  return { action: "set_budget", budget: { amount: Number(match[1]), currency } };
}

type DatedAmount = ExpenseAmount & { expenseDate: string };

export async function budgetProgress(env: Env, budget: DailyBudget, rows: DatedAmount[], day: string, fx?: FxRates) {
  const entries = rows.filter(row => row.expenseDate === day);
  const { amount, currency } = budget;
  const converted = entries.some(row => row.currencyOriginal !== currency);
  if (converted && !isReportingCurrency(currency)) {
    if (!fx || fx.fxDate !== day || !ratePerUsd(currency, fx)) fx = await getDailyFx(env.KV);
    if (!ratePerUsd(currency, fx)) throw new Error("Missing budget currency rate");
  }
  const spent = entries.reduce((sum, row) => sum + rowAmount(row, currency, fx), 0);
  const ratio = spent / amount;
  const level = ratio >= 1 - 1e-10 ? 100 : ratio >= 0.8 - 1e-10 ? 80 : 0;
  const balance = amount - spent;
  const status = `${converted ? "About " : ""}${formatMoney(spent, currency)} of ${formatMoney(amount, currency)} today. ` +
    `${formatMoney(Math.abs(balance), currency)} ${balance < 0 ? "over budget" : "left"}.`;
  return { level, status };
}

export async function applySettings(
  env: Env, storage: ConversationStorage, prefs: Preferences, request: SettingAction, rows: DatedAmount[],
): Promise<string> {
  const today = todayLocal();
  const active = tripOn(prefs.trips, today);
  let message: string;
  switch (request.action) {
    case "set_banter":
      prefs.banter = request.enabled;
      message = request.enabled ? "Banter is on. I’ll keep it occasional." : "Banter is off. I’ll keep confirmations simple.";
      break;
    case "show_trip": {
      const trips = prefs.trips.filter(trip => trip.to >= today);
      if (!trips.length) return `Travel mode is off. Purchases default to RWF. ${tripHelp}`;
      return trips.map(trip => `${trip.name} · ${trip.currency} · ${trip.from} through ${trip.to} · ${zoneLabel(tripZone(trip.name))} time`).join("\n") +
        "\nUse /trip off to end travel mode.";
    }
    case "start_trip": {
      const trip = request.trip;
      if (!trip.name.trim() || trip.name.length > 80 || !isIsoDate(trip.from) || !isIsoDate(trip.to) ||
          trip.from > trip.to || trip.to < calendarDate(localNow(), tripZone(trip.name))) return tripHelp;
      const conflict = prefs.trips.find(other => other.from <= trip.to && other.to >= trip.from);
      if (conflict) {
        const sameTrip = conflict.name.toLowerCase() === trip.name.toLowerCase() && conflict.currency === trip.currency;
        const extendsTrip = trip.from < conflict.from || trip.to > conflict.to;
        const another = prefs.trips.some(other => other !== conflict && other.from <= trip.to && other.to >= trip.from);
        if (!sameTrip || !extendsTrip || another)
          return `${conflict.name} is already set for ${conflict.from} through ${conflict.to}. Use /trip off to end it first.`;
        // Extending the same stay should never lose the original arrival date.
        if (trip.from < conflict.from) conflict.from = trip.from;
        if (trip.to > conflict.to) conflict.to = trip.to;
        message = `${conflict.name} now runs from ${conflict.from} through ${conflict.to} in ${conflict.currency}. Existing entries are unchanged.`;
        break;
      }
      prefs.trips.push(trip);
      message = `${trip.name} · ${trip.from} through ${trip.to} (${zoneLabel(tripZone(trip.name))} time). Purchases default to ${trip.currency} during this trip. You can still specify another currency. /trip off ends it early.`;
      break;
    }
    case "end_trip": {
      const trip = active ?? prefs.trips.find(candidate => candidate.from > today);
      if (!trip) return "Travel mode is already off.";
      if (trip.from < today) trip.to = localDayOffset(1);
      else prefs.trips = prefs.trips.filter(candidate => candidate !== trip);
      message = `Travel mode for ${trip.name} is off. Purchases default to RWF again.`;
      break;
    }
    case "clear_budget":
      delete prefs.budget;
      message = "Daily budget alerts are off.";
      break;
    case "set_budget":
    case "show_budget": {
      const budget = request.action === "set_budget" ? request.budget : prefs.budget;
      if (!budget || !Number.isFinite(budget.amount) || budget.amount <= 0) return budgetHelp;
      const progress = await budgetProgress(env, budget, rows, today);
      if (request.action === "show_budget") return `Daily budget · ${progress.status} ${budgetHelp}`;
      prefs.budget = { ...budget, alerted: { day: today, level: progress.level } };
      message = `Daily budget set. ${progress.status} I'll alert you at 80% and 100%. /budget off stops alerts.`;
      break;
    }
  }
  await storage.put(SETTINGS_KEY, prefs);
  return message;
}

// Compute against the successfully written rows, once per batch. Sending an
// alert must never cause an already committed expense to be retried.
export async function budgetAlert(
  env: Env, storage: ConversationStorage, prefs: Preferences, rows: DatedAmount[], changes: ConvertedRow[], fx: FxRates, showRemaining = false,
): Promise<{ text: string; warning: boolean }> {
  const day = todayLocal();
  const budget = prefs.budget;
  if (!budget || !changes.some(row => row.expenseDate === day)) return { text: "", warning: false };
  try {
    const updated = changes.map(row => ({ ...row, originalPerUsd: ratePerUsd(row.currencyOriginal, row.fx) }));
    const { level, status } = await budgetProgress(env, budget, [...rows, ...updated], day, fx);
    const previous = budget.alerted?.day === day ? budget.alerted.level : 0;
    if (level <= previous) return { text: showRemaining ? `\nDaily budget · ${status}` : "", warning: level > 0 };
    budget.alerted = { day, level };
    await storage.put(SETTINGS_KEY, prefs);
    const crossed = level === 100 && previous === 0 ? "80% and 100%" : `${level}%`;
    return { text: `\nDaily budget · reached ${crossed}. ${status}`, warning: true };
  } catch {
    return { text: "\nI couldn't check your daily budget. Try /budget.", warning: true };
  }
}
