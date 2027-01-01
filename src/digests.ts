import { todayLocal, withCalendar, zoneLabel } from "./calendar";
import { spendingBrief, type Briefing } from "./briefing";
import { localWeekday, monthQuery, startOfLocalWeek } from "./dates";
import { formatMoney } from "./format";
import { upcoming } from "./reminders";
import { budgetProgress, getPreferences, tripOn } from "./settings";
import type { ConversationStorage } from "./session";
import { listExpenseRows, type SheetExpenseRow } from "./sheets";
import { sendMessage } from "./telegram";
import { getDailyFx, ratePerUsd } from "./fx";
import { answerExpenseQuery, queryNeedsExchangeRate } from "./queries";
import type { Currency, DailyBudget, ExpenseQuery } from "./types";

export { monthQuery } from "./dates";

export async function checkInContext(storage: ConversationStorage) {
  const { trips, budget } = await getPreferences(storage);
  return withCalendar(trips, async () => ({
    trips, budget, agenda: await upcoming(storage), currency: tripOn(trips, todayLocal())?.currency ?? "RWF",
  }));
}

const period = (from: string, to: string, currency: Currency = "RWF"): ExpenseQuery => ({
  from, to, category: "", search: "", person: "", currency, view: "total",
});

// An FX outage should not hide what was actually paid or imply a partial total.
export async function digestBrief(env: Env, rows: SheetExpenseRow[], q: ExpenseQuery): Promise<Briefing> {
  if (!queryNeedsExchangeRate(rows, q)) return spendingBrief(rows, q);
  const fx = await getDailyFx(env.KV).catch(() => undefined);
  if (fx && ratePerUsd(q.currency, fx)) return spendingBrief(rows, q, fx);
  return { text: answerExpenseQuery(rows, {...q, view:"currencies"}) +
    "\nI couldn't convert the full total to " + q.currency + " right now.", bold: [] };
}

export async function dailyBrief(env: Env, rows: SheetExpenseRow[], context: { budget?: DailyBudget; agenda: string; currency?: Currency },
  includeEquivalents = false): Promise<Briefing> {
  const today = todayLocal();
  const entries = rows.filter(row => row.expenseDate === today);
  const { text, bold } = await digestBrief(env, entries, period(today, today, context.currency));
  const sections = [entries.length ? text : "Nothing logged today. If you missed a purchase, send the amount or a receipt."];
  if (entries.length && includeEquivalents) {
    const values = (["RWF","NGN","USD"] as const).filter(code => code !== (context.currency ?? "RWF"))
      .map(code => formatMoney(entries.reduce((sum, row) => sum + (code === "USD" ? row.amountUsd :
        code === "RWF" ? row.amountRwf : row.amountNgn), 0), code));
    sections.push("In other currencies\n" + values.join(" · "));
    bold.push("In other currencies");
  }
  if (context.budget) {
    try {
      const progress = await budgetProgress(env, context.budget, entries, today);
      sections.push(`Daily budget\n${progress.status}`);
      bold.push("Daily budget");
    } catch {
      sections.push("I couldn't check the daily budget. Try /budget later.");
    }
  }
  if (context.agenda) {
    sections.push(context.agenda);
    bold.push("Next 24 hours · " + zoneLabel());
  }
  return { text: sections.join("\n\n"), bold };
}

async function weeklyBrief(env: Env, rows: SheetExpenseRow[], currency: Currency): Promise<Briefing> {
  const week = await digestBrief(env, rows, period(startOfLocalWeek(), todayLocal(), currency));
  return { text: "This week\n" + week.text, bold: ["This week", ...week.bold] };
}

export async function buildOnDemandDigest(env: Env, storage: ConversationStorage, entries?: SheetExpenseRow[]): Promise<Briefing> {
  const [rows, context] = await Promise.all([entries ?? listExpenseRows(env), checkInContext(storage)]);
  const daily = await dailyBrief(env, rows, context);
  if (startOfLocalWeek() === todayLocal()) return daily;
  const week = await weeklyBrief(env, rows, context.currency);
  return { text: [daily.text, week.text].join("\n\n"), bold: [...daily.bold, ...week.bold] };
}

/** Share one sheet read for the nightly check-in, Sunday recap and monthly report. */
export async function runScheduledDigests(env: Env): Promise<void> {
  const chatId = Number(env.TELEGRAM_ALLOWED_USER_ID);
  if (!Number.isSafeInteger(chatId) || chatId <= 0) throw Error("Invalid owner ID for digests");
  const context = await env.LEDGER.getByName(env.GOOGLE_SHEET_ID).checkInContext();
  return withCalendar(context.trips, () => sendDigests(env, chatId, context));
}

async function sendDigests(env: Env, chatId: number, context: Awaited<ReturnType<typeof checkInContext>>) {
  const today = todayLocal();
  let rows: SheetExpenseRow[] | undefined;
  const send = async (key: string, hours: number, build: (saved: SheetExpenseRow[]) => Promise<Briefing> | Briefing) => {
    if (await env.KV.get(key)) return;
    rows ??= await listExpenseRows(env);
    const brief = await build(rows);
    await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, brief.text, { throwOnError: true, bold: brief.bold });
    await env.KV.put(key, "1", { expirationTtl: hours * 3600 });
  };

  await send(`digest:daily:${today}`, 36, async saved => {
    const brief = await dailyBrief(env, saved, context);
    const name = env.DISPLAY_NAME?.trim();
    const heading = name ? `Your day, ${name}` : "Your day";
    return { text: heading + "\n" + brief.text, bold: [heading, ...brief.bold] };
  });
  if (today.endsWith("-01")) {
    const month = new Date(Date.parse(today) - 86400000).toISOString().slice(0, 7);
    await send(`digest:monthly:${month}`, 24 * 35, async saved => {
      const brief = await digestBrief(env, saved, { ...monthQuery(month)!, currency: context.currency });
      return { text: "Monthly summary\n" + brief.text, bold: ["Monthly summary", ...brief.bold] };
    });
  }
  if (localWeekday() === 0) await send(`digest:weekly:${startOfLocalWeek()}`, 24 * 8, saved => weeklyBrief(env, saved, context.currency));
}
