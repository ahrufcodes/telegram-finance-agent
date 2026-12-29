import { followUps, followUpQuery, spendingBrief, throughToday } from "./briefing";
import { moneyAction, splitChangeAllowed, splitShare, type FinanceRequest } from "./finance";
import { scheduleAction, pendingPayment, reminderAction } from "./reminders";
import { reportPeriod, spendingReport } from "./reports";
import { buildOnDemandDigest, dailyBrief, monthQuery } from "./digests";
import { convertAmounts, getDailyFx, ratePerUsd, todayInKigali } from "./fx";
import { formatLogged, formatLoggedMany, formatUpdated } from "./format";
import { parseExpenseText } from "./parse";
import { loadPeopleMap, mergePeopleMaps, type PeopleMap } from "./people";
import { answerExpenseQuery, filterExpenses, queryNeedsExchangeRate } from "./queries";
import { duplicateWarning, receiptHash, receiptId } from "./receipts";
import { applySettings, budgetAlert, getPreferences, settingsCommand, tripOn } from "./settings";
import { getConversation, saveTurn, type ConversationStorage } from "./session";
import { appendExpenseRows, deleteLastExpenseRow, listExpenseRows, updateExpenseRow, type SheetExpenseRow } from "./sheets";
import { downloadTelegramFile, getMessageImageFileId, sendChatAction, sendMessage, sendStatus, sendPhoto, type Buttons, type TelegramUpdate } from "./telegram";
import { transcribeVoice } from "./transcribe";
import { readExpenseFromImage } from "./vision";
import type { Conversation, ConvertedRow, ExpenseQuery, FxRates, ParseResult, SettingAction } from "./types";

export type MutationProgress = { started: boolean };

function expenseButtons(id: string, many = false): Buttons {
  return [[
    { text: many ? "Edit last" : "Edit", callback_data: "edit:" + id },
    { text: many ? "Undo last" : "Undo", callback_data: "undo:" + id },
    { text: "Today's spending", callback_data: "today" },
  ]];
}

const reports: Partial<Record<string, FinanceRequest>> = {
  "/wallets": { kind: "wallets" }, "/income": { kind: "earnings" }, "/debts": { kind: "debts" },
  "/goals": { kind: "goals" }, "/subscriptions": { kind: "subscriptions" }, "/reminders": { kind: "reminders" },
  "/undo_money": { kind: "undo_money" },
};

export async function handleMessage(
  env: Env, message: NonNullable<TelegramUpdate["message"]>, storage: ConversationStorage,
  mutation: MutationProgress = { started: false },
): Promise<void> {
  const chatId = message.chat.id;
  const key = `${chatId}:${message.from!.id}`;
  const conversation = await getConversation(storage, key);
  let input = (message.text ?? message.caption ?? "").trim();
  const action = message.action;
  if (action === "today") input = "/today";
  if (conversation.editEntry && conversation.editEntry.expiresAt < Date.now()) delete conversation.editEntry;
  const command = input.split(/\s/)[0]?.toLowerCase().split("@")[0];
  const reply = async (text: string, kind?: NonNullable<Conversation["lastResult"]>["kind"], buttons?: Buttons, bold?: string[]): Promise<void> => {
    if (kind) conversation.lastResult = { kind, summary: text.slice(0, 4000) };
    await saveTurn(storage, key, conversation, input, text);
    await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, text, { throwOnError: true, ...(buttons && { buttons }), ...(bold?.length && { bold }) });
  };
  const finance = async (req: FinanceRequest, entries?: SheetExpenseRow[]) => {
    const schedule = ["subscribe", "remind", "stop", "reminders", "subscriptions"].includes(req.kind);
    const needsSheet = req.kind === "wallets" || req.kind === "debts" ||
      (req.kind === "moves" && req.moves.some(m => ["lend", "borrow", "collect", "repay"].includes(m.kind)));
    const rows = entries ?? (needsSheet ? await listExpenseRows(env) : []);
    mutation.started = ["moves", "stop", "remind", "subscribe", "undo_money"].includes(req.kind);
    const result = schedule ? await scheduleAction(storage, req) : await moneyAction(env, storage, rows, req);
    if (mutation.started) delete conversation.pending;
    await reply(result);
  };
  const report = async (rows: SheetExpenseRow[], query: ExpenseQuery, template = "") => {
    const visual = query.view === "chart" || query.view === "insights";
    const q = visual ? reportPeriod(query) : throughToday(query);
    const fx = queryNeedsExchangeRate(rows, q) ? await getDailyFx(env.KV) : undefined;
    if (fx && !ratePerUsd(q.currency, fx)) { await reply(`No exchange rate available for ${q.currency}.`); return; }
    conversation.lastQuery = q;
    conversation.lastListedRows = q.view === "list" ? filterExpenses(rows, q)
      .sort((a, b) => b.expenseDate.localeCompare(a.expenseDate) || b.rowNumber - a.rowNumber)
      .slice(0, 20).map(row => row.rowNumber) : undefined;
    if (conversation.pending?.kind === "query") delete conversation.pending;
    const buttons = followUps(conversation, q, rows);
    if (!visual) {
      if (!q.compareFrom && q.from && q.to && (q.view === "total" || q.view === "categories")) {
        const brief = spendingBrief(rows, q, fx);
        await reply(brief.text, "query", buttons, brief.bold);
      } else {
        await reply(answerExpenseQuery(rows, q, template, fx), "query", buttons);
      }
      return;
    }
    const result = spendingReport(rows, q, fx);
    if (result.chart) {
      try {
        const { renderChart } = await import("./chart");
        await sendPhoto(env.TELEGRAM_BOT_TOKEN, chatId, await renderChart(result.chart));
      } catch {
        console.warn("Chart unavailable, sending category totals");
        result.text = "I couldn't send the chart image.\n" + result.text;
      }
    }
    await reply(result.text, "query", buttons, [result.text.split("\n")[0]!, "Biggest category changes"]);
  };
  if (action?.startsWith("view:")) {
    const query = followUpQuery(conversation, action);
    if (!query) { await reply("This report has expired. Ask me for a fresh summary."); return; }
    input = `Show the ${query.view} for the selected spending report`;
    await report(await listExpenseRows(env), query);
    return;
  }
  if (command === "/start" || command === "/help") {
    await reply([
      "Hey! Tell me what you spent, ask about your spending, or send a voice note or receipt.",
      'Try “lunch was 35 Saudi riyals” or “how much went on AI last month?” You can follow up with “which ones?”, “in dollars?” or “break that down.”',
      'Travel with “I’m in Saudi Arabia until January 10”. /trip shows dates and /trip off ends it.',
      'Try “taxi 25 cash”, “coffee 10 SAR by card”, “show my Saudi trip”, or “what did I pay in SAR?”',
      "Track cash, cards, MoMo and bank transfers. /budget 150 SAR sets daily alerts. /budget off stops them.",
      'Set /wallets with “I have 2,000 SAR cash and 500 USD in my bank.” Try “exchanged 100 USD cash for 374 SAR cash.”',
      '“Received $3,000 salary” → /income. “I lent Casey 200 SAR” → /debts. “I paid dinner 180 SAR split three ways” logs your share.',
      '“I want to save $10,000 for travel by June” and “I set aside $100 for travel” → /goals.',
      '“Track Netflix $10 monthly on the 5th” → /subscriptions. “Remind me to pay rent every 1st” → /reminders. Times use Kigali.',
      '/chart shows spending by category. /insights compares periods. /undo_money reverses the last wallet, income, loan or savings message.',
      "/month shows spending by category. /undo removes the latest expense. /cancel drops an unfinished request.",
    ].join("\n"));
    return;
  }
  if (command === "/cancel" || /^(?:cancel|never\s*mind|forget (?:it|that))\s*[.!]?$/i.test(input)) {
    delete conversation.pending;
    delete conversation.editEntry;
    conversation.history = [];
    await reply("Okay, I've dropped that request. Your saved expenses are unchanged.");
    return;
  }
  if (command === "/today") {
    const date = todayInKigali();
    conversation.lastQuery = { from: date, to: date, category: "", person: "", search: "", currency: "RWF", view: "total" };
    const rows = await listExpenseRows(env);
    const brief = await dailyBrief(env, rows, { budget: (await getPreferences(storage)).budget, agenda: "" }, true);
    delete conversation.lastListedRows;
    await reply(brief.text, "query", followUps(conversation, conversation.lastQuery, rows), brief.bold);
    return;
  }
  if (command === "/digest") {
    const digest = await buildOnDemandDigest(env, storage);
    await reply(digest.text, undefined, undefined, digest.bold);
    return;
  }
  const args = input.replace(/^\S+\s*/, "").trim();
  if (Object.hasOwn(reports, command)) {
    await finance(reports[command]!);
    return;
  }
  if (command === "/month" || command === "/insights" || command === "/chart") {
    const query = monthQuery(args || todayInKigali().slice(0, 7));
    if (!query) { await reply(`Use ${command} or ${command} YYYY-MM.`); return; }
    if (command !== "/month") query.view = command === "/chart" ? "chart" : "insights";
    await report(await listExpenseRows(env), query);
    return;
  }
  const prefs = await getPreferences(storage);
  const settings = async (request: SettingAction | string, rows?: SheetExpenseRow[]) => {
    if (typeof request === "string") { await reply(request); return; }
    const needsRows = request.action === "show_budget" || request.action === "set_budget";
    const entries = rows ?? (needsRows ? await listExpenseRows(env) : []);
    await reply(await applySettings(env, storage, prefs, request, entries));
  };
  if (command === "/trip" || command === "/budget") {
    await settings(settingsCommand(command, args));
    return;
  }
  const undo = async (id?: string) => {
    const rows = await listExpenseRows(env);
    const target = rows.at(-1);
    if (target && (!id || id === target.entryId) && !await splitChangeAllowed(storage, rows, target)) {
      await reply("This split has a recorded repayment. Check /debts and correct the repayment first.");
      return;
    }
    mutation.started = true;
    const removed = await deleteLastExpenseRow(env, id ?? target?.entryId);
    if (!removed && id) { await reply("That entry is no longer the latest expense. Nothing removed."); return; }
    delete conversation.editEntry;
    delete conversation.pending;
    delete conversation.lastSavedRows;
    await reply(removed ? `Removed ${removed.description} (${removed.amount} ${removed.currency}).` : "There's nothing saved to undo.", "undo");
  };
  if (action?.startsWith("undo:") && action.slice(5)) { await undo(action.slice(5)); return; }
  if (action?.startsWith("edit:")) {
    const target = (await listExpenseRows(env)).find(r => r.entryId && r.entryId === action.slice(5));
    if (!target) { await reply("That expense is no longer available."); return; }
    conversation.editEntry = { id: target.entryId!, expiresAt: Date.now() + 15 * 60_000 };
    delete conversation.pending;
    input = "Edit " + target.description;
    await reply(`What should I change for ${target.description} (${target.amountOriginal} ${target.currencyOriginal})?${target.split ? " Give the full bill to change its price." : ""} Use /cancel to leave it unchanged.`);
    return;
  }
  if (action && /^(done|skip|snooze):/.test(action)) {
    input = action.startsWith("snooze:") ? "Remind me in one hour" : "Dismiss this occurrence";
    await reply(await reminderAction(storage, action));
    return;
  }
  const payment = action?.startsWith("paid:") ? await pendingPayment(storage, action) : undefined;
  if (action && !payment) { await reply("That button is no longer active."); return; }
  if (payment) input = "Confirmed payment for " + payment.item.description;
  if (command === "/undo" || /^undo[.!]?$/i.test(input)) {
    await undo();
    return;
  }
  if (command?.startsWith("/")) {
    await reply("Try /start for help or open the menu to see available commands.");
    return;
  }
  const voice = message.voice ?? message.audio;
  if (voice) {
    await sendStatus(env.TELEGRAM_BOT_TOKEN, chatId, "Listening…", "record_voice");
    const file = await downloadTelegramFile(env.TELEGRAM_BOT_TOKEN, voice.file_id);
    input = [await transcribeVoice(env.COHERE_API_KEY, file, env.AI), input].filter(Boolean).join("\n");
  }
  const image = getMessageImageFileId(message);
  const saveAgain = Boolean(image && /^save again[.!]?$/im.test(input));
  let photoHash: string | undefined;
  let rows: SheetExpenseRow[] | undefined;
  if (image) {
    await sendStatus(env.TELEGRAM_BOT_TOKEN, chatId, "Reading your photo…", "upload_photo");
    const file = await downloadTelegramFile(env.TELEGRAM_BOT_TOKEN, image.fileId);
    photoHash = receiptHash(file.bytes);
    rows = await listExpenseRows(env);
    const warning = duplicateWarning(rows, photoHash);
    if (warning && !saveAgain) { await reply(warning); return; }
    if (saveAgain) input = input.replace(/^save again[.!]?$/im, "").trim();
    const extraction = await readExpenseFromImage(env.COHERE_API_KEY, file, input);
    input = `Receipt extraction (may contain errors):\n${extraction}\nUser caption: ${input || "(none)"}`;
  }
  if (!input) {
    await reply("Send text, a voice note, or a receipt photo—for example, transport 500.");
    return;
  }
  await sendChatAction(env.TELEGRAM_BOT_TOKEN, chatId, "typing");
  rows ??= await listExpenseRows(env);
  if (payment && rows.some(row => row.entryId?.endsWith(payment.suffix))) {
    await payment.complete();
    await reply("That renewal is already logged.");
    return;
  }
  const selected = rows.find(row => row.entryId && row.entryId === conversation.editEntry?.id);
  if (conversation.editEntry && !selected) {
    delete conversation.editEntry;
    await reply("The selected expense is no longer available. Nothing changed.");
    return;
  }
  const references = conversation.lastQuery ? filterExpenses(rows, conversation.lastQuery)
    .sort((a, b) => b.expenseDate.localeCompare(a.expenseDate) || b.rowNumber - a.rowNumber).slice(0, 20) : [];
  const savedReferences = rows.filter(row => conversation.lastSavedRows?.includes(row.rowNumber));
  const recentRows = [...new Map([...rows.slice(-20), ...references, ...savedReferences, ...(selected ? [selected] : [])].map(row => [row.rowNumber, row])).values()];
  const learnedKey = `people:${message.from!.id}`;
  const learnedPeople = await storage.get<PeopleMap>(learnedKey) ?? {};
  const decision: ParseResult = payment ? {
    intent: "log", items: [{ ...payment.item, trip: tripOn(prefs.trips, payment.item.expense_date!)?.name }],
    edit: null, ask: null, people: [],
  } : await parseExpenseText(env.COHERE_API_KEY, input,
    mergePeopleMaps(await loadPeopleMap(env.KV, env.KNOWN_PEOPLE_JSON), learnedPeople), {
    conversation, recentRows, receipt: Boolean(image), model: env.COHERE_CHAT_MODEL,
    availableTags: [...new Set(rows.flatMap(row => row.tags))].slice(0, 200),
    trips: prefs.trips, savedTrips: [...new Set(rows.flatMap(row => row.trip ? [row.trip] : []))],
  });
  if (selected && !payment && (["log", "undo", "settings", "finance"].includes(decision.intent) ||
      (decision.intent === "edit" && decision.targetRow !== selected.rowNumber))) {
    await reply(`You're editing ${selected.description}. Tell me what to change or use /cancel first.`);
    return;
  }
  if (decision.intent === "briefing") {
    const digest = await buildOnDemandDigest(env, storage, rows);
    await reply(digest.text, undefined, undefined, digest.bold);
    return;
  }
  if (decision.intent === "finance" && decision.finance) {
    await finance(decision.finance, rows);
    return;
  }
  if (decision.intent === "settings" && decision.settings) {
    await settings(decision.settings, rows);
    return;
  }
  if (decision.continuesReceipt) photoHash ??= conversation.pending?.receiptId;
  if (decision.people.length) {
    const additions = Object.fromEntries(decision.people.map(person => [person.name, person.tags]));
    await storage.put(learnedKey, mergePeopleMaps(learnedPeople, additions));
  }
  if (decision.intent === "ask") {
    const question = decision.ask || "What would you like me to do?";
    conversation.pending = {
      priorText: input, question, draft: decision, receiptId: photoHash, expiresAt: Date.now() + 30 * 60 * 1000,
      kind: decision.clarificationFor ?? (decision.items.length ? "log" : "chat"),
    };
    await reply(question);
    return;
  }
  if (decision.intent === "query" && decision.query) {
    await report(rows, decision.query, decision.reply);
    return;
  }
  if (decision.intent === "chat") {
    await reply(decision.reply || "I'm here—go on.");
    return;
  }
  if (decision.intent === "cancel") {
    delete conversation.pending;
    delete conversation.editEntry;
    conversation.history = [];
    await reply("Okay, I've dropped that request. Your saved expenses are unchanged.");
    return;
  }
  if (decision.intent === "undo") {
    if (conversation.pending) {
      await reply("Use /cancel to discard the unfinished request, or /undo to remove the latest saved expense.");
    } else await undo();
    return;
  }
  if (decision.intent === "edit" && decision.edit) {
    const target = recentRows.find(row => row.rowNumber === decision.targetRow);
    if (!target) { await reply("I couldn't identify that saved row. Ask me to list it first."); return; }
    const patch = decision.edit;
    const currency = patch.currency ?? target.currencyOriginal;
    const split = target.split && { ...target.split, total: patch.amount ?? target.split.total };
    const amount = split ? splitShare(split.total, split.count, currency) : patch.amount ?? target.amountOriginal;
    if (amount <= 0) { await reply("That share is too small for this currency."); return; }
    // Description/tag/date edits preserve the recorded exchange rates.
    const priceChanged = patch.amount !== null || patch.currency !== null;
    let fx = savedRates(target);
    if (!fx || (priceChanged && !ratePerUsd(currency, fx))) fx = await getDailyFx(env.KV);
    if (priceChanged && !ratePerUsd(currency, fx)) {
      await reply(`I couldn't get an exchange rate for ${currency} to update this expense.`);
      return;
    }
    const converted = priceChanged
      ? convertAmounts(amount, currency, fx)
      : { amountRwf: target.amountRwf, amountNgn: target.amountNgn, amountUsd: target.amountUsd };
    const date = patch.expense_date ?? target.expenseDate;
    const trip = date === target.expenseDate ? target.trip : tripOn(prefs.trips, date)?.name;
    const updated: ConvertedRow = {
      entryId: target.entryId, split,
      paymentMethod: patch.paymentMethod ?? target.paymentMethod, trip: patch.trip ?? trip, receiptId: target.receiptId,
      description: patch.description ?? target.description, tags: patch.tags ?? target.tags,
      currencyOriginal: currency, amountOriginal: amount, ...converted,
      expenseDate: date, rawText: input, fx,
    };
    if (priceChanged && !await splitChangeAllowed(storage, rows, target, updated)) {
      await reply("This change would conflict with a recorded repayment. Check /debts first.");
      return;
    }
    mutation.started = true;
    await updateExpenseRow(env, target.rowNumber, updated, target.rawText);
    delete conversation.pending;
    delete conversation.editEntry;
    conversation.lastSavedRows = [target.rowNumber];
    const alert = await budgetAlert(env, storage, prefs, rows.filter(row => row.rowNumber !== target.rowNumber), [updated], fx, true);
    await reply(formatUpdated(updated) + alert, "edit", updated.entryId ? expenseButtons(updated.entryId) : undefined);
    return;
  }
  if (decision.intent !== "log" || !decision.items.length) {
    await reply("I couldn't resolve that request. Please say what to log, change, or look up.");
    return;
  }
  const receipt = photoHash ? receiptId(photoHash, decision.items) : undefined;
  if (receipt && !saveAgain) {
    const warning = duplicateWarning(rows, receipt);
    if (warning) {
      if (decision.continuesReceipt) delete conversation.pending;
      await reply(warning);
      return;
    }
  }
  const fx = await getDailyFx(env.KV);
  const missing = decision.items.find(item => item.currency && !ratePerUsd(item.currency, fx));
  if (missing) {
    await reply(`I couldn't get an exchange rate for ${missing.currency}. No expenses from this message were saved.`);
    return;
  }
  const converted: ConvertedRow[] = decision.items.map(item => {
    if (!item.currency || !item.expense_date || item.amount <= 0) throw new Error("Incomplete expense draft");
    return {
      entryId: `${Date.now()}${payment?.suffix ?? "-" + crypto.randomUUID().slice(0, 12)}`, split: item.split,
      paymentMethod: item.paymentMethod, trip: item.trip, receiptId: receipt,
      description: item.description, tags: item.tags, amountOriginal: item.amount,
      currencyOriginal: item.currency, ...convertAmounts(item.amount, item.currency, fx),
      expenseDate: item.expense_date, rawText: decision.items.length > 1
        ? `${item.description} — ${item.amount} ${item.currency}` : input,
      fx,
    };
  });
  mutation.started = true;
  conversation.lastSavedRows = await appendExpenseRows(env, converted);
  await payment?.complete();
  delete conversation.pending;
  const alert = await budgetAlert(env, storage, prefs, rows, converted, fx, true);
  const confirmation = converted.length === 1 ? formatLogged(converted[0]!) : formatLoggedMany(converted);
  await reply(confirmation + alert, "log", expenseButtons(converted.at(-1)!.entryId!, converted.length > 1));
}

function savedRates(row: SheetExpenseRow): FxRates | null {
  return row.rwfPerUsd > 0 && row.ngnPerUsd > 0 ? {
    rates: row.originalPerUsd ? { [row.currencyOriginal]: row.originalPerUsd } : {},
    rwfPerUsd: row.rwfPerUsd, ngnPerUsd: row.ngnPerUsd, fxDate: row.rateDate, source: row.rateSource,
  } : null;
}
