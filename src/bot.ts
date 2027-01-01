import { rememberReply, repliedEntries } from "./reply-context";
import { todayLocal, zoneLabel } from "./calendar";
import { followUps, followUpQuery, spendingBrief, throughToday } from "./briefing";
import { moneyAction, splitChangeAllowed, splitShare, type FinanceRequest } from "./finance";
import { scheduleAction, pendingPayment, reminderAction } from "./reminders";
import { reportPeriod, spendingReport } from "./reports";
import { buildOnDemandDigest, dailyBrief, monthQuery } from "./digests";
import { convertAmounts, getDailyFx, ratePerUsd } from "./fx";
import { formatLogged, formatLoggedMany, formatUpdated } from "./format";
import { resumePhoto } from "./photo-recovery";
import type { PhotoRun } from "./photo-batches";
import { enrichTags } from "./tags";
import { parseExpenseText } from "./parse";
import { loadPeopleMap, mergePeopleMaps, type PeopleMap } from "./people";
import { answerExpenseQuery, filterExpenses, listedEntries, queryNeedsExchangeRate } from "./queries";
import { withoutInvoice, receiptDetails, type ReceiptDetails } from "./receipt-currency";
import { currencyOffer, receiptPreview, reviewReceipt } from "./receipt-review";
import { confirmedMatch, loadMatch, rememberMatch, matchButtons, matchKey, matchQuestion, originalSummary, proposeMatch, type MatchDraft } from "./receipt-matches";
import { duplicateWarning, receiptHash, receiptId, receiptIdentity } from "./receipts";
import { applySettings, budgetAlert, getPreferences, settingsCommand, tripOn } from "./settings";
import { clearPaymentPrompts, getConversation, saveTurn, type ConversationStorage } from "./session";
import { attachToManualEntry, appendExpenseRows, deleteLastExpenseRow, listExpenseRows, updateExpenseRow, type SheetExpenseRow } from "./sheets";
import { downloadTelegramFile, getMessageImageFileId, sendChatAction, sendMessage, sendPhoto, type Buttons, type TelegramUpdate } from "./telegram";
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
  mutation: MutationProgress = { started: false }, run?: PhotoRun,
): Promise<void> {
  const chatId = message.chat.id;
  const key = `${chatId}:${message.from!.id}`;
  const image = getMessageImageFileId(message);
  const voice = message.voice ?? message.audio;
  const conversation: Conversation = run
    ? { history: [], updatedAt: Date.now(), pending: run.pending }
    : await getConversation(storage, key);
  // Captions and answers belonging to a receipt must never run standalone bot commands.
  let input = image || voice || run ? "" : (message.text ?? message.caption ?? "").trim();
  const action = message.action;
  const targetIds = !image && !run ? await repliedEntries(storage, message.reply_to_message?.message_id) : undefined;
  let confirmedIds: string[] | undefined;
  let confirmedPhoto: number | undefined;
  if (action === "today") input = "/today";
  if (conversation.editEntry && conversation.editEntry.expiresAt < Date.now()) delete conversation.editEntry;
  const command = input.split(/\s/)[0]?.toLowerCase().split("@")[0];
  const reply = async (text: string, kind?: NonNullable<Conversation["lastResult"]>["kind"], buttons?: Buttons, bold?: string[], aside?: string): Promise<void> => {
    if (run) return;
    if (kind) conversation.lastResult = { kind, summary: text.slice(0, 4000) };
    if (aside) {
      conversation.recentBanter = [...(conversation.recentBanter ?? []), aside].slice(-5);
      text += "\n\n" + aside;
    }
    // The draft retains the extraction while needed. Keep the OCR transcript
    // out of unrelated future chat prompts and the long-lived conversation.
    await saveTurn(storage, key, conversation, image ? "Sent a receipt photo" : input, text);
    const sentIds: number[] = [];
    await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, text, { throwOnError: true,
      ...(confirmedIds && {sentIds}), ...(buttons && { buttons }), ...(bold?.length && { bold }) });
    if (confirmedIds) {
      if (!action) sentIds.push(message.message_id);
      if (confirmedPhoto) sentIds.push(confirmedPhoto);
      await rememberReply(storage, sentIds, confirmedIds);
    }
  };
  const pendingPhoto = conversation.pending?.receiptFileId || conversation.pending?.receiptId ? conversation.pending : undefined;
  const recheck = async () => {
    if (pendingPhoto?.secondPhoto && run) {
      run.result.status = "pending";
      run.result.question = pendingPhoto.question;
      run.result.approval = pendingPhoto.approval;
      return;
    }
    if (!pendingPhoto?.receiptFileId) {
      await reply("There’s no open photo to recheck. Use /pending to find a receipt or resend it.");
      return;
    }
    let reviewed;
    try {
      await sendChatAction(env.TELEGRAM_BOT_TOKEN, chatId, "upload_photo");
      reviewed = await reviewReceipt(env, pendingPhoto);
    } catch {
      const text = "I couldn’t verify the photo on this pass. Nothing saved. The draft is still open.";
      if (run) {
        run.result.status = "pending";
        run.result.question = text;
        run.result.retryRead = true;
      }
      await reply(text);
      return;
    }
    conversation.pending = reviewed;
    if (run) {
      run.pending = reviewed;
      run.result.status = "pending";
      run.result.question = reviewed.question;
      run.result.approval = reviewed.approval;
      return;
    }
    await reply(reviewed.question, undefined, reviewed.approval ? [[
      { text: "Save", callback_data: "approve-photo:" + reviewed.approval },
      { text: "Skip", callback_data: "drop-photo:" + reviewed.receiptMessageId },
    ]] : undefined);
  };
  const approve = action?.startsWith("approve-photo:");
  if (approve && (!pendingPhoto?.approval || action !== "approve-photo:" + pendingPhoto.approval ||
      pendingPhoto.draft.intent !== "log")) {
    if (run) { run.result.status = "pending"; run.result.question = pendingPhoto?.question; }
    await reply("That preview has expired. Nothing changed.");
    return;
  }
  if (action?.startsWith("review-photo:") && action !== "review-photo:" + pendingPhoto?.receiptMessageId) {
    await reply("That photo is no longer open. Use /pending to see the current drafts.");
    return;
  }
  if (command === "/recheck" && input.includes(" ") && !/^\/recheck\s+#?1$/i.test(input)) {
    await reply("Use /pending to see which photos are still open.");
    return;
  }
  if (action?.startsWith("review-photo:") || command === "/recheck" || (run && !image && message.text === "/recheck")) {
    await recheck();
    return;
  }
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
    const needsFx = queryNeedsExchangeRate(rows, q);
    const fx = needsFx ? await getDailyFx(env.KV).catch(() => undefined) : undefined;
    conversation.lastQuery = q;
    conversation.lastListedRows = q.view === "list" || q.view === "lookup"
      ? listedEntries(filterExpenses(rows, q), q.view).map(row => row.rowNumber) : undefined;
    if (conversation.pending?.kind === "query") delete conversation.pending;
    const buttons = followUps(conversation, q, rows);
    if (needsFx && (!fx || !ratePerUsd(q.currency, fx))) {
      const totals = answerExpenseQuery(rows, { ...q, view: "currencies" });
      await reply(totals + "\nI couldn't convert the full total to " + q.currency + " right now.", "query", buttons);
      return;
    }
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
      `“Track Netflix $10 monthly on the 5th” → /subscriptions. “Remind me to pay rent every 1st” → /reminders. Times use ${zoneLabel()}.`,
      '/chart shows spending by category. /insights compares periods. /undo_money reverses the last wallet, income, loan or savings message.',
      "/banter shows your preference. Use /banter on or /banter off.",
      "/pending shows unfinished receipts and possible duplicates. Try “all CAD” for a shared currency, /recheck to reread a photo or /combine CAD for two sections of one bill.",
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
  const prefs = await getPreferences(storage);
  const reporting = tripOn(prefs.trips, todayLocal())?.currency ?? "RWF";
  if (command === "/today") {
    const date = todayLocal();
    conversation.lastQuery = { from: date, to: date, category: "", person: "", search: "", currency: reporting, view: "total" };
    const rows = await listExpenseRows(env);
    const brief = await dailyBrief(env, rows, { budget: prefs.budget, agenda: "", currency: reporting }, true);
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
    const query = monthQuery(args || todayLocal().slice(0, 7));
    if (!query) { await reply(`Use ${command} or ${command} YYYY-MM.`); return; }
    query.currency = reporting;
    if (command !== "/month") query.view = command === "/chart" ? "chart" : "insights";
    await report(await listExpenseRows(env), query);
    return;
  }
  const settings = async (request: SettingAction | string, rows?: SheetExpenseRow[]) => {
    if (typeof request === "string") { await reply(request); return; }
    const needsRows = request.action === "show_budget" || request.action === "set_budget";
    const entries = rows ?? (needsRows ? await listExpenseRows(env) : []);
    await reply(await applySettings(env, storage, prefs, request, entries));
  };
  if (command === "/banter") {
    const mode = args.toLowerCase();
    if (mode === "on" || mode === "off") await settings({ action: "set_banter", enabled: mode === "on" });
    else await reply("Banter is " + (prefs.banter === false ? "off" : "on") + ". Use /banter on or /banter off.");
    return;
  }
  if (command === "/trip" || command === "/budget") {
    await settings(settingsCommand(command, args));
    return;
  }
  const undo = async (id?: string) => {
    const rows = await listExpenseRows(env);
    const target = rows.at(-1);
    if (message.reply_to_message && (targetIds?.length !== 1 || target?.entryId !== targetIds[0])) {
      await reply("That reply doesn’t identify the single latest expense. Nothing removed.");
      return;
    }
    if (!target || (id && target.entryId !== id)) {
      await reply(id ? "That entry is no longer the latest expense. Nothing removed." : "There's nothing saved to undo.");
      return;
    }
    if (!await splitChangeAllowed(storage, rows, target)) {
      await reply("This split has a recorded repayment. Check /debts and correct the repayment first.");
      return;
    }
    mutation.started = true;
    const removed = await deleteLastExpenseRow(env, id ?? target.entryId, target);
    if (!removed) { await reply("The latest row changed. Nothing removed."); return; }
    delete conversation.editEntry;
    delete conversation.pending;
    delete conversation.lastSavedRows;
    await reply(`Removed ${removed.description} (${removed.amount} ${removed.currency}).`, "undo");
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
  let rows: SheetExpenseRow[] | undefined;
  let separate: MatchDraft | undefined;
  if (action?.startsWith("match:")) {
    const match = /^match:(choose|view|same|attach|separate):([a-f0-9-]{36})$/.exec(action);
    rows = await listExpenseRows(env);
    const found = match && await loadMatch(storage, match[2]!, rows);
    if (!found) {
      await reply("That choice has expired or the saved entry changed. No expense was added. Check /pending.");
      return;
    }
    const { draft, original } = found;
    const target = original[0]!;
    const key = matchKey(draft.card.id);
    const choice = match[1];
    if (choice === "choose") {
      await reply(matchQuestion(draft.card), undefined, matchButtons(draft.card));
      return;
    }
    if (choice === "view") {
      await reply(originalSummary(original), undefined, matchButtons(draft.card));
      return;
    }
    if (choice === "same") {
      await rememberMatch(storage, draft);
      await storage.delete(key);
      await reply("Kept entry #" + target.rowNumber + ". No duplicate added.");
      return;
    }
    if (choice === "attach") {
      if (!draft.card.attach || original.length !== 1 || target.receiptId) {
        await reply("This entry already has a receipt or the amounts differ. Nothing changed.");
        return;
      }
      mutation.started = true;
      await storage.delete(key);
      const attached = await attachToManualEntry(env, target, draft.receipt);
      if (!attached) { await reply("The entry changed before I could link it. No expense was added."); return; }
      await reply("Linked the receipt fingerprint to #" + target.rowNumber + ". No photo stored. Your total is unchanged.");
      return;
    }
    separate = draft;
    input = "Save this receipt as a separate purchase";
  }
  const payment = action?.startsWith("paid:") ? await pendingPayment(storage, action) : undefined;
  const useCode = action?.startsWith("photo-code:");
  if (useCode) {
    if (currencyOffer(pendingPhoto, prefs.trips)?.callback_data !== action) {
      await reply("That currency choice is out of date. Check /pending. Nothing changed.");
      return;
    }
    input = action!.split(":").at(-1)!;
  }
  if (action && !useCode && !payment && !approve && !separate) { await reply("That button is no longer active."); return; }
  if (payment) input = "Confirmed payment for " + payment.item.description;
  if (command === "/undo" || /^undo[.!]?$/i.test(input)) {
    await undo();
    return;
  }
  if (command?.startsWith("/")) {
    await reply("Try /start for help or open the menu to see available commands.");
    return;
  }
  if (image || voice || run) input = (message.text ?? message.caption ?? "").trim();
  const saveAgain = Boolean(image && /^save again[.!]?$/im.test(input));
  if (!image && !run && conversation.pending?.receiptId) input = input.replace(/^#1[\s,:-]+/, "");
  let details: ReceiptDetails | undefined;
  let photoHash = separate ? receiptIdentity(separate.receipt).file : undefined;
  let receiptFileId = separate?.fileId ?? image?.fileId;
  if (image) {
    if (!run) await sendChatAction(env.TELEGRAM_BOT_TOKEN, chatId, "upload_photo");
    if (run) {
      if (!input && await resumePhoto(storage,run,image.fileId)) return;
      run.source = {stage:"download",caption:input};
    }
    const file = await downloadTelegramFile(env.TELEGRAM_BOT_TOKEN, image.fileId);
    photoHash = receiptHash(file.bytes);
    if (run?.source) {
      run.source.hash=photoHash;
      if (!input && await resumePhoto(storage,run,image.fileId,photoHash)) return;
      run.source.stage="sheet";
    }
    rows = await listExpenseRows(env);
    const warning = duplicateWarning(rows, photoHash);
    if (warning && !saveAgain) {
      if (run) run.result.status = "duplicate";
      await reply(warning);
      return;
    }
    const confirmed = !saveAgain && await confirmedMatch(storage, rows, photoHash);
    if (confirmed) {
      if (run) run.result.status = "duplicate";
      await reply("You marked this photo as the same purchase as #" + confirmed + ". I skipped it. To log a separate purchase, resend with “save again” on its own caption line.");
      return;
    }
    if (saveAgain) input = input.replace(/^save again[.!]?$/im, "").trim();
    if (run?.source) { run.source.stage="vision"; run.source.caption=input; }
    const extraction = await readExpenseFromImage(env, file, input);
    details = receiptDetails(extraction, input);
    input = `Receipt extraction (may contain errors):\n${withoutInvoice(extraction)}\nUser caption: ${input || "(none)"}`;
    if (run?.source) {
      run.source.stage="parser";
      run.source.extraction=input;
      run.source.details=details;
    }
  }
  if (approve) input = "Save the reviewed receipt";
  if (!input) {
    await reply("Send text, a voice note, or a receipt photo—for example, transport 500.");
    return;
  }
  if (!run) await sendChatAction(env.TELEGRAM_BOT_TOKEN, chatId, "typing");
  rows ??= await listExpenseRows(env);
  if (payment && rows.some(row => row.entryId?.endsWith(payment.suffix))) {
    await payment.complete();
    await reply("That renewal is already logged.");
    return;
  }
  const selected = !image && !separate && rows.find(row => row.entryId && row.entryId === conversation.editEntry?.id);
  if (!image && !separate && conversation.editEntry && !selected) {
    delete conversation.editEntry;
    await reply("The selected expense is no longer available. Nothing changed.");
    return;
  }
  const repliedRows = targetIds && rows.filter(row => row.entryId && targetIds.includes(row.entryId));
  if (targetIds && repliedRows?.length !== targetIds.length) {
    await reply("That saved purchase changed or was removed. Nothing changed. Ask me to list the entries again.");
    return;
  }
  const references = conversation.lastQuery ? filterExpenses(rows, conversation.lastQuery)
    .sort((a, b) => b.expenseDate.localeCompare(a.expenseDate) || b.rowNumber - a.rowNumber).slice(0, 20) : [];
  const savedReferences = rows.filter(row => conversation.lastSavedRows?.includes(row.rowNumber));
  const recentRows = [...new Map([...rows.slice(-20), ...references, ...savedReferences, ...(repliedRows ?? []), ...(selected ? [selected] : [])].map(row => [row.rowNumber, row])).values()];
  const learnedKey = `people:${message.from!.id}`;
  if (!separate) clearPaymentPrompts(conversation, input);
  const personalContext = !separate && !run && !image && !conversation.pending?.receiptId && !payment;
  const learnedPeople = personalContext ? await storage.get<PeopleMap>(learnedKey) ?? {} : {};
  let knownPeople = personalContext
    ? mergePeopleMaps(await loadPeopleMap(env.KV, env.KNOWN_PEOPLE_JSON), learnedPeople) : {};
  // A visibly cropped bill is input for a joint review. Asking the parser
  // to manufacture a complete, separately payable purchase can discard it.
  const decision: ParseResult = run && image && details?.partial ? {
    intent:"ask", items:[], edit:null, people:[], clarificationFor:"log",
    ask:"This looks like part of a longer receipt. For two sections, use /combine with the currency code.",
  } : separate ? {
    intent: "log", items: separate.items, edit: null, ask: null, people: [],
  } : approve ? { ...pendingPhoto!.draft, continuesReceipt: true } : payment ? {
    intent: "log", items: [{ ...payment.item, trip: tripOn(prefs.trips, payment.item.expense_date!)?.name }],
    edit: null, ask: null, people: [],
  } : await parseExpenseText(env.OPENAI_API_KEY, input, knownPeople, {
    banter: personalContext && prefs.banter !== false && !conversation.pending && !conversation.editEntry,
    conversation: repliedRows ? { ...conversation, pending: undefined } : conversation,
    repliedRows, recentRows: run ? [] : recentRows, receipt: Boolean(image), receiptDetails: details,
    availableTags: [...new Set([...rows].reverse().flatMap(row => row.tags))].slice(0, 400),
    trips: prefs.trips, savedTrips: [...new Set(rows.flatMap(row => row.trip ? [row.trip] : []))],
  });
  if (!run && !targetIds && message.reply_to_message && decision.intent === "edit") {
    await reply("I can’t verify which entry that reply refers to. Ask me to list the expenses and select an entry to edit.");
    return;
  }
  if (decision.reviewReceipt) { await recheck(); return; }
  // Cropped item lists need a complete bill. Never post a fragment on its own.
  if (image && details?.partial && decision.intent === "log") {
    decision.intent="ask";
    decision.ask="This photo cuts through the item list. Send both sections and use /combine with the currency code, or send the full bill.";
    decision.clarificationFor="log";
  }
  if (run && !image && (!decision.continuesReceipt || !["log","ask"].includes(decision.intent))) {
    run.result.status = "pending";
    run.result.question = run.pending?.question;
    return;
  }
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
  if (decision.continuesReceipt && !approve && pendingPhoto?.receiptDetails?.partial && decision.intent==="log") {
    decision.intent="ask";
    decision.ask="I need the full receipt. Use /combine with the currency code for two sections, or send the whole bill.";
  }
  if (decision.continuesReceipt && !image) {
    photoHash = conversation.pending?.receiptId;
    receiptFileId = conversation.pending?.receiptFileId;
    details = conversation.pending?.receiptDetails;
  }
  if (personalContext && decision.people.length) {
    const additions = Object.fromEntries(decision.people.map(person => [person.name, person.tags]));
    knownPeople = mergePeopleMaps(knownPeople, additions);
    await storage.put(learnedKey, mergePeopleMaps(learnedPeople, additions));
  }
  if (decision.intent === "ask" && pendingPhoto && !image && !decision.continuesReceipt && !run) {
    // An unrelated clarification must not erase the only reference to the original photo.
    await reply(decision.ask || pendingPhoto.question);
    return;
  }
  if (decision.intent === "ask") {
    const question = decision.ask || "What would you like me to do?";
    conversation.pending = {
      saveAgain: saveAgain || (decision.continuesReceipt && pendingPhoto?.saveAgain),
      priorText: decision.continuesReceipt && conversation.pending ? conversation.pending.priorText : input,
      receiptMessageId: image ? message.message_id : decision.continuesReceipt ? conversation.pending?.receiptMessageId : undefined,
      question, draft: decision, receiptId: photoHash, receiptFileId, receiptDetails: details, expiresAt: Date.now() + 30 * 60 * 1000,
      kind: decision.clarificationFor ?? (decision.items.length ? "log" : "chat"),
    };
    const offer = currencyOffer(conversation.pending, prefs.trips);
    if (run) {
      run.result.offer = offer;
      run.pending = conversation.pending;
      run.result.status = "pending";
      run.result.question = question.slice(0, 150);
      run.result.label = details?.merchant || decision.items[0]?.description.slice(0, 38) || run.result.label;
    }
    await reply(question, undefined, photoHash ? [[
      ...(offer ? [offer] : []),
      { text: "Recheck photo", callback_data: "review-photo:" + conversation.pending.receiptMessageId },
    ]] : undefined);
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
    if (amount < 0 || (amount === 0 && (split || !target.receiptId || target.amountOriginal !== 0))) { await reply("That share is too small for this currency."); return; }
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
    if (target.entryId) confirmedIds = [target.entryId];
    const alert = await budgetAlert(env, storage, prefs, rows.filter(row => row.rowNumber !== target.rowNumber), [updated], fx, true);
    await reply(formatUpdated(updated) + alert.text, "edit", updated.entryId ? expenseButtons(updated.entryId) : undefined);
    return;
  }
  if (decision.intent !== "log" || !decision.items.length) {
    await reply("I couldn't resolve that request. Please say what to log, change, or look up.");
    return;
  }
  const explicitRepeat = saveAgain || (decision.continuesReceipt && pendingPhoto?.saveAgain);
  const second = approve ? pendingPhoto?.secondPhoto : undefined;
  const receipt = separate?.receipt ?? (photoHash ? receiptId(photoHash, decision.items, details, explicitRepeat, second?.hash) : undefined);
  if (receipt && !separate && !explicitRepeat) {
    const warning = duplicateWarning(rows, receipt);
    if (warning) {
      if (decision.continuesReceipt) delete conversation.pending;
      if (run) run.result.status = "duplicate";
      await reply(warning);
      return;
    }
  }
  if (!approve && decision.previewOnly && photoHash && receiptFileId) {
    const preview = receiptPreview({
      saveAgain: explicitRepeat, priorText: image ? input : pendingPhoto!.priorText, draft:decision, question:"", receiptId:photoHash,
      receiptFileId, receiptMessageId: image ? message.message_id : pendingPhoto!.receiptMessageId,
      receiptDetails:details, expiresAt:Date.now()+30*60000, kind:"log",
    }, decision);
    if (run) {
      run.pending = preview;
      Object.assign(run.result, {status:"pending",question:preview.question,approval:preview.approval});
    } else {
      conversation.pending = preview;
      await reply(preview.question, undefined, [[
        {text:"Save",callback_data:"approve-photo:"+preview.approval},
        {text:"Skip",callback_data:"drop-photo:"+preview.receiptMessageId},
      ]]);
    }
    return;
  }
  if (receipt && !separate && !explicitRepeat && receiptFileId) {
    const card = await proposeMatch(env, storage, rows, receipt, receiptFileId, decision.items, second?.fileId);
    if (card) {
      if (decision.continuesReceipt || image) delete conversation.pending;
      if (run) { run.result.status = "match"; run.result.match = card; }
      await reply(matchQuestion(card), undefined, matchButtons(card));
      return;
    }
  }
  if (run?.source) run.source.stage="fx";
  const fx = await getDailyFx(env.KV).catch(() => undefined);
  if (!fx) {
    if (run) run.result.status = "failed";
    await reply("I couldn't get exchange rates. Nothing was saved. Please try again later.");
    return;
  }
  const missing = decision.items.find(item => item.currency && !ratePerUsd(item.currency, fx));
  if (missing) {
    await reply(`I couldn't get an exchange rate for ${missing.currency}. No expenses from this message were saved.`);
    return;
  }
  const converted: ConvertedRow[] = decision.items.map(item => {
    if (!item.currency || !item.expense_date || (item.amount <= 0 && !(receipt && item.free && item.amount === 0))) throw new Error("Incomplete expense draft");
    return {
      entryId: `${Date.now()}${payment?.suffix ?? "-" + crypto.randomUUID().slice(0, 12)}`, split: item.split,
      paymentMethod: item.paymentMethod, trip: item.trip, receiptId: receipt,
      description: item.description, tags: enrichTags(item, knownPeople, Boolean(receipt)), amountOriginal: item.amount,
      currencyOriginal: item.currency, ...convertAmounts(item.amount, item.currency, fx),
      expenseDate: item.expense_date, rawText: decision.items.length > 1
        ? `${item.description} — ${item.amount} ${item.currency}` : input,
      fx,
    };
  });
  const buttons = expenseButtons(converted.at(-1)!.entryId!, converted.length > 1);
  // Consume the button before attempting the append, even if its response is lost.
  if (separate) await storage.delete(matchKey(separate.card.id));
  mutation.started = true;
  conversation.lastSavedRows = await appendExpenseRows(env, converted);
  confirmedIds = converted.map(row => row.entryId!);
  if (decision.continuesReceipt) confirmedPhoto = pendingPhoto?.receiptMessageId;
  if (run) {
    const first = converted[0]!;
    run.result.status = "saved";
    run.result.label = details?.merchant || first.description.slice(0, 44) + (converted.length > 1 ? " + " + (converted.length - 1) : "");
    run.result.rows = conversation.lastSavedRows;
    run.result.entryIds = confirmedIds;
    run.result.total = { amount: converted.reduce((sum, row) => sum + row.amountOriginal, 0), currency: first.currencyOriginal };
  }
  await payment?.complete();
  if (!separate && (!conversation.pending?.receiptId || decision.continuesReceipt || image)) delete conversation.pending;
  const alert = await budgetAlert(env, storage, prefs, rows, converted, fx, true);
  const country = decision.receiptResolution?.country;
  const region = country && new Intl.DisplayNames(["en"], { type: "region" }).of(country);
  if (run) {
    run.result.alert = alert.text;
    run.result.region = region;
    return;
  }
  const confirmation = converted.length === 1 ? formatLogged(converted[0]!) : formatLoggedMany(converted);
  const note = region ? `\nI inferred ${converted[0]!.currencyOriginal} from the shop’s location (${region}).` : "";
  const aside = !alert.warning && !note && !payment && !receipt && converted.length === 1 ? decision.banter : undefined;
  await reply(confirmation + note + alert.text, "log", buttons, undefined, aside);
}

function savedRates(row: SheetExpenseRow): FxRates | null {
  return row.rwfPerUsd > 0 && row.ngnPerUsd > 0 ? {
    rates: row.originalPerUsd ? { [row.currencyOriginal]: row.originalPerUsd } : {},
    rwfPerUsd: row.rwfPerUsd, ngnPerUsd: row.ngnPerUsd, fxDate: row.rateDate, source: row.rateSource,
  } : null;
}
