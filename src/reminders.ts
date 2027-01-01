import { homeZone, localStamp as stamp, localZone, wallTime, zoneLabel } from "./calendar";
import type { FinanceRequest, ScheduleRequest } from "./finance";
import { formatMoney } from "./format";
import type { ConversationStorage } from "./session";
import { sendMessage } from "./telegram";
import type { ParsedItem } from "./types";

const KEY = "schedules";
type Schedule = ScheduleRequest & {
  zone?: string; id: string; anchorDay: number; pending?: string; snoozeUntil?: number; expires?: number;
};
const when = (s: ScheduleRequest & { pending?: string; zone?: string }) => s.frequency === "once" && s.pending ? Infinity : wallTime(s.date, s.time, s.zone ?? homeZone);
const nextEvent = (s: Schedule) => Math.min(when(s), s.snoozeUntil ?? Infinity);
const get = async (store: ConversationStorage, now = Date.now()) =>
  (await store.get<Schedule[]>(KEY) ?? []).filter(s => !s.expires || s.expires > now);
const price = (s: Schedule) => s.price ? " · " + formatMoney(s.price.amount, s.price.currency) : "";
const dueLabel = (s: Schedule) => `${s.name}${price(s)} · ${s.frequency} · ${s.date} ${s.time} ${zoneLabel(s.zone ?? homeZone)}`;
const button = (s: Schedule, action: string, text: string) => ({ text, callback_data: `${action}:${s.id}:${s.pending}` });
const buttons = (s: Schedule) => [[
  s.price ? button(s, "paid", "Mark paid") : button(s, "done", "Done"),
  button(s, "snooze", "In 1 hour"),
  ...(s.price ? [button(s, "skip", "Skip logging")] : []),
]];

async function save(store: ConversationStorage, schedules: Schedule[]) {
  schedules.sort((a, b) => nextEvent(a) - nextEvent(b));
  const next = schedules.length ? nextEvent(schedules[0]!) : Infinity;
  await Promise.all([store.put(KEY, schedules), Number.isFinite(next) ? store.setAlarm(next) : store.deleteAlarm()]);
}

export async function upcoming(store: ConversationStorage, now = Date.now()) {
  const events = (await get(store, now)).filter(s => nextEvent(s) > now && nextEvent(s) <= now + 86400000)
    .sort((a, b) => nextEvent(a) - nextEvent(b));
  if (!events.length) return "";
  const lines = events.slice(0, 3).map(s => {
    const time = stamp(nextEvent(s));
    const day = time.slice(0, 10) === stamp(now).slice(0, 10) ? "Today" : "Tomorrow";
    return `• ${day}, ${time.slice(11)} · ${s.name}${price(s)}`;
  });
  if (events.length > 3) lines.push(`Plus ${events.length - 3} more.`);
  return [`Next 24 hours · ${zoneLabel()}`, ...lines].join("\n");
}

export async function reminderAction(store: ConversationStorage, action: string, now = Date.now()) {
  const schedules = await get(store, now);
  const [verb, id, date] = action.split(":");
  const s = schedules.find(item => item.id === id && item.pending && item.pending === date);
  if (!s || !verb || action !== `${verb}:${id}:${date}` ||
    (verb !== "snooze" && verb !== (s.price ? "skip" : "done"))) return "That reminder is no longer active.";
  if (verb === "snooze") {
    if (s.snoozeUntil && s.snoozeUntil > now) return `Already set for ${stamp(s.snoozeUntil)} ${zoneLabel()}.`;
    if (now + 3600000 >= when(s)) return "Your next reminder is already due within the hour.";
    s.snoozeUntil = now + 3600000;
    if (s.frequency === "once") s.expires = s.snoozeUntil + 86400000;
    await save(store, schedules);
    return `I'll remind you about ${s.name} at ${stamp(s.snoozeUntil)} ${zoneLabel()}.`;
  }
  delete s.pending;
  delete s.snoozeUntil;
  if (s.frequency === "once") schedules.splice(schedules.indexOf(s), 1);
  await save(store, schedules);
  const next = s.frequency === "once" ? "" : ` Next reminder on ${s.date} at ${s.time} ${zoneLabel(s.zone ?? homeZone)}.`;
  return (s.price ? `Skipped this ${s.name} renewal. No expense logged.` : `Done · ${s.name}.`) + next;
}

export async function scheduleAction(store: ConversationStorage, req: FinanceRequest, now = Date.now()) {
  const schedules = await get(store, now);
  if (req.kind === "subscriptions" || req.kind === "reminders") {
    const list = schedules.filter(s => Number.isFinite(nextEvent(s)) && !!s.price === (req.kind === "subscriptions"));
    return list.length ? list.map(s => `• ${dueLabel(s)}` +
      (s.snoozeUntil ? ` · snoozed until ${stamp(s.snoozeUntil)}` : "") +
      (s.price && s.pending ? ` · awaiting payment for ${s.pending}` : "")).join("\n\n") :
      `No active ${req.kind}.`;
  }
  if (req.kind !== "stop" && req.kind !== "remind" && req.kind !== "subscribe") throw Error("Expected a schedule");
  // A delivered one-off with no snooze only exists to support its buttons.
  const same = schedules.find(s => Number.isFinite(nextEvent(s)) && s.name.toLowerCase() === req.name.toLowerCase());
  if (req.kind === "stop") {
    if (!same) return "I couldn't find that name. Check /subscriptions or /reminders.";
    await save(store, schedules.filter(s => s !== same));
    return `Stopped reminders for ${same.name}.${same.price ? " Your provider subscription is unchanged." : ""}`;
  }
  if (same) return `Already scheduled · ${dueLabel(same)}. Say “stop reminders for ${same.name}” before replacing it.`;
  const dormant = schedules.findIndex(s => !Number.isFinite(nextEvent(s)) && s.name.toLowerCase() === req.name.toLowerCase());
  if (dormant >= 0) schedules.splice(dormant, 1);
  if (schedules.length >= 100) return "You have 100 active schedules. Stop one before adding another.";
  const schedule: Schedule = { ...req, zone: localZone(), id: crypto.randomUUID().slice(0, 12), anchorDay: Number(req.date.slice(-2)) };
  if (when(schedule) <= now) return `What future date and time should I use? Times are in ${zoneLabel()}.`;
  await save(store, [...schedules, schedule]);
  return `Scheduled · ${dueLabel(schedule)}.${req.price ? " Tap Mark paid when charged to record the expense." : ""}`;
}

function advance(s: Schedule, now: number) {
  // Use calendar months, keeping the original day through short months and leap years.
  const date = new Date(s.date + "T00:00:00Z");
  do {
    if (s.frequency === "monthly" || s.frequency === "yearly") {
      date.setUTCMonth(date.getUTCMonth() + (s.frequency === "monthly" ? 2 : 13), 0);
      date.setUTCDate(Math.min(s.anchorDay, date.getUTCDate()));
    } else date.setUTCDate(date.getUTCDate() + (s.frequency === "weekly" ? 7 : 1));
    s.date = date.toISOString().slice(0, 10);
  } while (when(s) <= now);
}

export async function deliverReminders(env: Env, store: ConversationStorage, now = Date.now()) {
  const schedules = await get(store, now);
  const due = schedules.filter(s => nextEvent(s) <= now).slice(0, 10);
  if (!due.length) await save(store, schedules);
  for (const s of due) {
    const regular = when(s) <= now;
    if (regular) s.pending = s.date;
    const heading = s.price ? `${s.name} is due${price(s)}` : `Reminder · ${s.name}`;
    const text = s.price ? `${heading}\nDue ${s.pending} · ${s.frequency}\n\nAlready charged? Tap Mark paid to log it. If you already logged it, tap Skip logging.`
      : `${heading}\n\nTap Done when you're finished, or I can remind you in an hour.`;
    try {
      await sendMessage(env.TELEGRAM_BOT_TOKEN, Number(env.TELEGRAM_ALLOWED_USER_ID), text,
        { throwOnError: true, buttons: buttons(s), bold: [heading] });
    } catch {
      await store.setAlarm(now + 5 * 60_000);
      return;
    }
    delete s.snoozeUntil;
    if (s.frequency === "once") s.expires = now + 86400000;
    else if (regular) advance(s, now);
    await save(store, schedules);
  }
}

export async function pendingPayment(store: ConversationStorage, action: string) {
  const schedules = await get(store);
  const schedule = schedules.find(s => s.pending && s.price && `paid:${s.id}:${s.pending}` === action);
  if (!schedule?.price || !schedule.pending) return;
  const { amount, currency, method } = schedule.price;
  const item: ParsedItem = { description: schedule.name, amount, currency, paymentMethod: method,
    expense_date: schedule.pending, tags: ["subscriptions"] };
  return { item, suffix: `-sub-${schedule.id}-${schedule.pending}`, complete: async () => {
    delete schedule.pending;
    delete schedule.snoozeUntil;
    await save(store, schedules);
  } };
}
