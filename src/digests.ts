import { spendingBrief, type Briefing } from "./briefing";
import { kigaliWeekday, monthQuery, startOfKigaliWeek } from "./dates";
import { formatMoney } from "./format";
import { todayInKigali } from "./fx";
import { upcoming } from "./reminders";
import { budgetProgress, getPreferences } from "./settings";
import type { ConversationStorage } from "./session";
import { listExpenseRows, type SheetExpenseRow } from "./sheets";
import { sendMessage } from "./telegram";
import type { DailyBudget, ExpenseQuery } from "./types";

export { monthQuery } from "./dates";

export async function checkInContext(storage: ConversationStorage) {
  const [prefs, agenda] = await Promise.all([getPreferences(storage), upcoming(storage)]);
  return { budget: prefs.budget, agenda };
}

const period = (from: string, to: string): ExpenseQuery => ({
  from, to, category: "", search: "", person: "", currency: "RWF", view: "total",
});

export async function dailyBrief(env: Env, rows: SheetExpenseRow[], context: { budget?: DailyBudget; agenda: string },
  includeEquivalents = false): Promise<Briefing> {
  const today = todayInKigali();
  const entries = rows.filter(row => row.expenseDate === today);
  const { text, bold } = spendingBrief(entries, period(today, today));
  const sections = [entries.length ? text : "Nothing logged today. If you missed a purchase, send the amount or a receipt."];
  if (entries.length && includeEquivalents) {
    const ngn = entries.reduce((sum, r) => sum + r.amountNgn, 0);
    const usd = entries.reduce((sum, r) => sum + r.amountUsd, 0);
    sections.push(`In other currencies\n${formatMoney(ngn, "NGN")} · ${formatMoney(usd, "USD")}`);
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
    bold.push("Next 24 hours · Kigali");
  }
  return { text: sections.join("\n\n"), bold };
}

function weeklyBrief(rows: SheetExpenseRow[]): Briefing {
  const week = spendingBrief(rows, period(startOfKigaliWeek(), todayInKigali()));
  return { text: "This week\n" + week.text, bold: ["This week", ...week.bold] };
}

export async function buildOnDemandDigest(env: Env, storage: ConversationStorage, entries?: SheetExpenseRow[]): Promise<Briefing> {
  const [rows, context] = await Promise.all([entries ?? listExpenseRows(env), checkInContext(storage)]);
  const daily = await dailyBrief(env, rows, context);
  if (startOfKigaliWeek() === todayInKigali()) return daily;
  const week = weeklyBrief(rows);
  return { text: [daily.text, week.text].join("\n\n"), bold: [...daily.bold, ...week.bold] };
}

/** Share one sheet read for the nightly check-in, Sunday recap and monthly report. */
export async function runScheduledDigests(env: Env): Promise<void> {
  const chatId = Number(env.TELEGRAM_ALLOWED_USER_ID);
  if (!Number.isSafeInteger(chatId) || chatId <= 0) throw Error("Invalid owner ID for digests");
  const today = todayInKigali();
  let rows: SheetExpenseRow[] | undefined;
  const send = async (key: string, hours: number, build: (saved: SheetExpenseRow[]) => Promise<Briefing> | Briefing) => {
    if (await env.KV.get(key)) return;
    rows ??= await listExpenseRows(env);
    const brief = await build(rows);
    await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, brief.text, { throwOnError: true, bold: brief.bold });
    await env.KV.put(key, "1", { expirationTtl: hours * 3600 });
  };

  await send(`digest:daily:${today}`, 36, async saved => {
    const context = await env.LEDGER.getByName(env.GOOGLE_SHEET_ID).checkInContext();
    const brief = await dailyBrief(env, saved, context);
    const name = env.DISPLAY_NAME?.trim();
    const heading = name ? `Your day, ${name}` : "Your day";
    return { text: heading + "\n" + brief.text, bold: [heading, ...brief.bold] };
  });
  if (today.endsWith("-01")) {
    const month = new Date(Date.parse(today) - 86400000).toISOString().slice(0, 7);
    await send(`digest:monthly:${month}`, 24 * 35, saved => {
      const brief = spendingBrief(saved, monthQuery(month)!);
      return { text: "Monthly summary\n" + brief.text, bold: ["Monthly summary", ...brief.bold] };
    });
  }
  if (kigaliWeekday() === 0) await send(`digest:weekly:${startOfKigaliWeek()}`, 24 * 8, weeklyBrief);
}
