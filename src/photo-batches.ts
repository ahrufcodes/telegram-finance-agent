import { getPreferences } from "./settings";
import { currencyOffer } from "./receipt-review";
import { rememberReply, repliedEntries } from "./reply-context";
import { prepareAlbum } from "./photo-album";
import { keepForReview, type PhotoSource } from "./photo-recovery";
import { standaloneCode } from "./receipt-currency";
import { matchKey, openMatches, type MatchCard } from "./receipt-matches";
import { choiceKey, currencyChoice, pairReminder, suggestPair } from "./photo-choices";
import { routePhotoReply } from "./photo-replies";
import { formatMoney } from "./format";
import { getConversation, saveTurn } from "./session";
import { sendChatAction, sendMessage, type Buttons, type TelegramUpdate } from "./telegram";
import type { Currency, PendingSession } from "./types";

type Message = NonNullable<TelegramUpdate["message"]>;
type Photo = {
  id: number;
  messageId: number;
  fileId: string;
  caption?: string;
  answer?: { number: number; quote: string; approval?: string };
};
export type BatchDraft = { number: number; messageId: number; label: string; pending: PendingSession };
export type PhotoResult = {
  number: number;
  match?: MatchCard;
  resumed?: boolean;
  retryRead?: boolean;
  sheetIssue?: string;
  status: "match" | "saved" | "duplicate" | "pending" | "failed" | "uncertain";
  label: string;
  question?: string;
  total?: { amount: number; currency: Currency };
  rows?: number[];
  entryIds?: string[];
  alert?: string;
  approval?: string;
  offer?: { text: string; callback_data: string };
  region?: string;
  messageId?: number;
};
export type PhotoRun = { source?: PhotoSource; result: PhotoResult; pending?: PendingSession };
type Batch = {
  group?: string;
  due: number;
  photos: Photo[];
  results: PhotoResult[];
  offset?: number;
  summaryFailures?: number;
  albumReview?: string;
  separate?: boolean;
};
const prefix = "photo-batch:";
const drafts = "photo-draft:";
const quietMs = 2000;
const first = async (store: DurableObjectStorage) =>
  (await store.list<Batch>({ prefix, limit: 1 })).entries().next().value;

// Persist file IDs, never image bytes. Telegram can deliver the next update immediately,
// even for webhooks configured with just one connection.
export async function enqueuePhoto(store: DurableObjectStorage, id: number, message: Message, fileId: string) {
  await store.transaction(async (tx) => {
    if (await tx.get("update:" + id)) return;
    const now = Date.now();
    const group = message.media_group_id;
    const candidates = await tx.list<Batch>({ prefix, reverse: true, ...(group ? {} : { limit: 1 }) });
    const existing = [...candidates].find(
      ([, batch]) =>
        batch.group === group &&
        !batch.photos[0]?.answer &&
        batch.offset === undefined &&
        batch.photos.length < 10 &&
        (group || batch.due >= now),
    );
    const [key, batch]: [string, Batch] = existing ?? [
      prefix + String(id).padStart(16, "0"),
      { group, due: now, photos: [], results: [] },
    ];
    batch.photos.push({ id, messageId: message.message_id, fileId, caption: message.caption });
    batch.photos.sort((a, b) => a.messageId - b.messageId);
    batch.due = now + quietMs;
    const alarm = await tx.getAlarm();
    await tx.put(key, batch);
    await tx.put("update:" + id, { status: "queued", startedAt: now });
    if (alarm === null || batch.due < alarm) await tx.setAlarm(batch.due);
  });
}

// Reminders and photos share a single alarm. Preserve the earlier deadline, including
// after a reminder was scheduled, snoozed or deleted.
export async function armPhotoAlarm(store: DurableObjectStorage) {
  const queued = await first(store);
  if (!queued) return;
  const alarm = await store.getAlarm();
  if (alarm === null || alarm > queued[1].due) await store.setAlarm(queued[1].due);
}

export async function openDrafts(store: DurableObjectStorage) {
  const open: BatchDraft[] = [];
  for (const [key, draft] of await store.list<BatchDraft>({ prefix: drafts })) {
    if (draft.pending.expiresAt <= Date.now()) {
      await store.delete(key);
      await store.delete(choiceKey);
    } else open.push(draft);
  }
  return open.sort((a, b) => a.number - b.number);
}

export const draftKey = (messageId: number) => drafts + messageId;

function photoButtons(results: PhotoResult[]): Buttons {
  const choices = results.flatMap((r) => {
    if (r.match) return [{ text: "Review #" + r.number, callback_data: "match:choose:" + r.match.id }];
    if (r.status === "pending" && r.messageId) {
      const skip = { text: "Skip #" + r.number, callback_data: "drop-photo:" + r.messageId };
      if (r.offer) return [{...r.offer, text: r.offer.text + " for #" + r.number}, skip];
      if (r.retryRead) return [{text:"Recheck #" + r.number, callback_data:"review-photo:"+r.messageId},skip];
      return r.approval ? [{ text: "Save #" + r.number, callback_data: "approve-photo:" + r.approval }, skip] : [skip];
    }
    return [];
  });
  const buttons: Buttons = [];
  for (let i = 0; i < choices.length; i += 3) buttons.push(choices.slice(i, i + 3));
  const pair = results.filter(r=>r.status==="pending" && r.messageId && !r.approval);
  if (pair.length===2 && pair[0]!.messageId!==pair[1]!.messageId) {
    buttons.push([{text:"Review as one receipt",callback_data:"pair-photos:"+pair.map(r=>r.messageId).join(":")}]);
  }
  return buttons;
}

function singleDraft(pending?: PendingSession): BatchDraft | undefined {
  if (!pending?.receiptId || !pending.receiptMessageId || !pending.receiptFileId) return;
  const label = pending.receiptDetails?.merchant || pending.draft.items[0]?.description || "";
  return { number: 1, messageId: pending.receiptMessageId, label, pending };
}

// A second upload must not overwrite a question from a previous, standalone photo.
async function keepEarlierPhoto(store: DurableObjectStorage, id: number) {
  const key = id + ":" + id;
  const conversation = await getConversation(store, key);
  const earlier = singleDraft(conversation.pending);
  if (!earlier) return;
  const open = await openDrafts(store);
  earlier.number = (open.at(-1)?.number ?? 0) + 1;
  delete conversation.pending;
  await store.transaction(async (tx) => {
    await tx.put(draftKey(earlier.messageId), earlier);
    await tx.put("conversation:" + key, conversation);
  });
}

async function manageDrafts(env: Env, store: DurableObjectStorage, message: Message, open: BatchDraft[]) {
  const id = message.chat.id;
  const key = id + ":" + id;
  const conversation = await getConversation(store, key);
  const single = singleDraft(conversation.pending);
  const drop = message.action?.match(/^drop-photo:(\d+)$/);
  if (drop) {
    const messageId = Number(drop[1]);
    const draft = open.find((d) => d.messageId === messageId);
    let removed = false;
    if (draft) {
      removed = await store.delete(draftKey(messageId));
      await store.delete(choiceKey);
    } else if (single?.messageId === messageId) {
      delete conversation.pending;
      conversation.history = [];
      await store.put("conversation:" + key, conversation);
      removed = true;
    }
    await sendMessage(
      env.TELEGRAM_BOT_TOKEN,
      id,
      removed
        ? "Skipped that photo. Your saved expenses are unchanged."
        : "That draft is no longer open. No expenses were changed.",
    );
    return;
  }
  const batches = [...(await store.list<Batch>({ prefix })).values()];
  const waiting = batches.reduce((n, batch) => n + (batch.albumReview ? 0 : batch.photos.length - batch.results.length), 0);
  const messages: string[] = [];
  if (waiting) messages.push("Still processing " + waiting + (waiting === 1 ? " receipt." : " receipts."));
  if (single) open.push(single);
  const { trips } = await getPreferences(store);
  const results = open.map(
    (d): PhotoResult => ({
      number: d.number,
      messageId: d.messageId,
      label: d.label,
      status: "pending",
      question: d.pending.question,
      offer: currencyOffer(d.pending, trips),
      approval: d.pending.approval,
      retryRead: d.pending.retryRead,
    }),
  );
  const reminder = open.length === 2 ? await pairReminder(store, open) : undefined;
  if (reminder) { messages.push(reminder); for (const r of results) delete r.offer; }
  else for (const r of results) messages.push("#" + r.number + (r.label ? " · " + r.label : "") + " — " + r.question);
  const matches = await openMatches(store);
  if (matches.length) {
    messages.push("Possible duplicates · choose a receipt to review");
    for (const { card } of matches) {
      const number = (results.at(-1)?.number ?? 0) + 1;
      results.push({ number, status: "match", match: card, label: "" });
      messages.push("#" + number + "  " + card.incoming);
    }
  }
  if (!messages.length) messages.push("All caught up. No receipts are waiting.");
  if (!reminder && results.some(r => r.status === "pending" && !r.retryRead && !r.approval)) messages.push("Reply to the photo or answer by number. Skip drops only that draft.");
  await sendMessage(env.TELEGRAM_BOT_TOKEN, id, messages.join("\n"), { buttons: photoButtons(results.slice(0, 30)) });
}

export async function queueDraftReply(env: Env, store: DurableObjectStorage, id: number, message: Message) {
  if (!message.text && !/^(?:(?:drop|review|approve)-photo|photo-choice|photo-code|pair-photos):/.test(message.action ?? "")) return false;
  const open = await openDrafts(store);
  if (message.action?.startsWith("drop-photo:") || /^\/pending(?:@\w+)?\s*$/i.test(message.text?.trim() ?? "")) {
    await manageDrafts(env, store, message, open);
    return true;
  }
  if (message.action?.startsWith("photo-code:")) {
    const { trips } = await getPreferences(store);
    const target = open.find(d => currencyOffer(d.pending, trips)?.callback_data === message.action);
    if (!target) return false; // The standalone draft or an expired button is handled in handleMessage.
    if (await pairReminder(store,open)) {
      await manageDrafts(env, store, message, open);
      return true;
    }
    message = {...message, action:undefined, text:message.action.split(":").at(-1),
      reply_to_message:{message_id:target.messageId}};
  }
  const pair = message.action?.match(/^pair-photos:(\d+):(\d+)$/);
  if (pair) {
    const [left,right]=pair.slice(1).map(id=>open.find(d=>d.messageId===Number(id)));
    if (!left || !right || left===right) {
      await sendMessage(env.TELEGRAM_BOT_TOKEN,message.chat.id,"Those photos are no longer open together. Check /pending.");
      return true;
    }
    message = {...message,action:undefined,text:"/combine #"+left.number+" #"+right.number};
  }
  const approval = message.action?.match(/^approve-photo:([a-f0-9-]+)$/)?.[1];
  const review = message.action?.match(/^review-photo:(\d+)$/)?.[1];
  const selected = approval ? open.find(d => d.pending.approval === approval)
    : review ? open.find(d => d.messageId === Number(review)) : undefined;
  if (!message.text && !selected && !message.action?.startsWith("photo-choice:")) return false;
  if (/^\/cancel(?:@\w+)?(?:\s|$)/i.test(message.text?.trim() ?? "")) {
    // This runs on the same serialized lane as writes. Finished rows remain intact.
    await store.delete(choiceKey);
    const batches = await store.list<Batch>({ prefix });
    const matches = await openMatches(store);
    const keys = [...matches.map(d => matchKey(d.card.id)), ...batches.keys(), ...open.map((d) => draftKey(d.messageId))];
    if (keys.length)
      await store.transaction(async (tx) => {
        for (const key of keys) await tx.delete(key);
        for (const batch of batches.values()) {
          for (const photo of batch.photos.slice(batch.results.length)) {
            if (!photo.answer) await tx.put("update:" + photo.id, { status: "done", startedAt: Date.now() });
          }
        }
      });
    if (!batches.size) return false;
    const saved = [...batches.values()].flatMap((batch) => batch.results).filter((r) => r.status === "saved").length;
    const key = message.chat.id + ":" + message.chat.id;
    const conversation = await getConversation(store, key);
    delete conversation.pending;
    delete conversation.editEntry;
    conversation.history = [];
    const text =
      "Stopped processing photos. " +
      (saved ? "Already saved from this batch: " + saved + "." : "No saved rows were removed.");
    await saveTurn(store, key, conversation, "/cancel", text);
    await sendMessage(env.TELEGRAM_BOT_TOKEN, message.chat.id, text);
    return true;
  }
  if (await repliedEntries(store, message.reply_to_message?.message_id)) return false;
  const resolved = !selected && (open.length || message.action?.startsWith("photo-choice:"))
    ? await currencyChoice(env,store,message,open) : undefined;
  if (resolved === true) return true;
  if (!open.length && /^\/combine(?:@\w+)?(?:\s|$)/i.test(message.text?.trim() ?? "")) {
    await sendMessage(env.TELEGRAM_BOT_TOKEN,message.chat.id,"I need two open photos. Send both parts in one album, then use /combine with the currency code.");
    return true;
  }
  if (!open.length) return false;
  const recheck = message.text?.trim().match(/^\/recheck(?:@\w+)?(?:\s+#?(\d+))?$/i);
  const target = recheck?.[1] ? open.find(d => d.number === Number(recheck[1])) : open.length === 1 ? open[0] : undefined;
  const answers = selected ? [{ number: selected.number, quote: "/recheck", approval }]
    : recheck ? (target ? [{ number: target.number, quote: "/recheck" }] : [])
    : resolved ?? await routePhotoReply(env, message, open);
  if (!answers) return false;
  if (!answers.length) {
    if (open.length === 2 && await pairReminder(store, open)) {
      await manageDrafts(env, store, message, open);
      return true;
    }
    const list = open.map((d) => "#" + d.number + (d.label ? " " + d.label : "")).join(", ");
    await sendMessage(
      env.TELEGRAM_BOT_TOKEN,
      message.chat.id,
      "Which photo do you mean? " + list + ". Include the photo number and your answer, or say all and the currency code.",
    );
    return true;
  }
  // A model-routed shared code must get exactly the same overlap protection
  // as the short-answer path, including for replies in other languages.
  if (!resolved && answers.length === open.length && answers.length === 2 && answers.every(a=>a.quote===answers[0]?.quote) &&
      standaloneCode(answers[0]!.quote) && open.every(d=>!d.pending.approval)) {
    const checked = await currencyChoice(env,store,{...message,text:"both "+answers[0]!.quote},open);
    if (checked === true) return true;
  }
  if (!approval && answers.some(answer => {
    const pending=open.find(d=>d.number===answer.number)?.pending;
    return pending?.secondPhoto || ((pending?.approval || pending?.retryRead) && answer.quote !== "/recheck");
  })) {
    await manageDrafts(env,store,message,open);
    return true;
  }
  const photos = answers.map((answer) => {
    const draft = open.find((d) => d.number === answer.number)!;
    return { id, messageId: draft.messageId, fileId: draft.pending.receiptFileId!, answer };
  });
  await store.transaction(async (tx) => {
    const due = Date.now() + 250;
    const alarm = await tx.getAlarm();
    await tx.put(prefix + String(id).padStart(16, "0"), { photos, results: [], due } satisfies Batch);
    if (alarm === null || due < alarm) await tx.setAlarm(due);
  });
  return true;
}

export function batchSummary(results: PhotoResult[]) {
  const saved = results.filter((r) => r.status === "saved");
  const totals = new Map<Currency, number>();
  for (const { total } of saved) {
    if (total) totals.set(total.currency, (totals.get(total.currency) ?? 0) + total.amount);
  }
  const reviewing = results.length > 1 && results.every(r=>r.status==="pending");
  const lines = reviewing ? [results.length+" photos open · nothing saved yet"] :
    results.length === 1
      ? [saved.length ? "Receipt saved." : "Receipt update"]
      : [`Saved ${saved.length} of ${results.length} receipts${saved.length > 1 ? " separately" : ""}.`];
  if (totals.size && saved.length > 1) lines.push([...totals].map(([c, n]) => formatMoney(n, c)).join(" · "));
  if (saved.length)
    lines.push(
      "",
      ...saved.map(
        (r) =>
          `#${r.number}  ${r.label} · ${formatMoney(r.total!.amount, r.total!.currency)}${r.region ? " (" + r.region + ")" : ""}`,
      ),
    );
  const numbers = (status: PhotoResult["status"]) =>
    results
      .filter((r) => r.status === status)
      .map((r) => "#" + r.number)
      .join(", ");
  const duplicates = numbers("duplicate"),
    failed = numbers("failed"),
    uncertain = numbers("uncertain");
  if (duplicates) lines.push("", "Skipped possible duplicates: " + duplicates + ".");
  const sheetIssues = results.filter(r => (r.status === "failed" || r.status === "uncertain") && r.sheetIssue);
  for (const issue of new Set(sheetIssues.map(r => r.sheetIssue))) {
    const refs = sheetIssues.filter(r => r.sheetIssue === issue).map(r => "#" + r.number);
    lines.push(refs.join(", ") + " — " + issue);
  }
  if (failed) lines.push("Couldn’t finish " + failed + ". Check /pending before resending.");
  const resumed = results.filter(r=>r.resumed);
  if (resumed.length) lines.push("Already open · " + resumed.map(r=>"#"+r.number).join(", ") + ". I kept the original drafts.");
  if (results.some(r=>r.retryRead)) lines.push("Photos kept for review. No need to upload them again.");
  if (uncertain) lines.push("Check the sheet for " + uncertain + " before resending. I couldn’t confirm the save.");
  const matches = results.filter(r => r.match);
  if (matches.length) {
    lines.push("", "Possible duplicates · not added");
    for (const r of matches) lines.push("#" + r.number + "  " + r.match!.incoming + "\n    " + r.match!.saved);
  }
  const questions = new Map<string, string[]>();
  for (const r of results.filter((r) => r.status === "pending")) {
    const q = r.question!;
    const group = questions.get(q) ?? [];
    group.push("#" + r.number + (r.label ? " (" + r.label + ")" : ""));
    questions.set(q, group);
  }
  if (questions.size) {
    lines.push("", ...(reviewing ? [] : ["Still open"]), ...[...questions].map(([q, refs]) => refs.join(", ") + " — " + q));
    const waiting = results.filter(r=>r.status==="pending" && !r.retryRead && !r.approval && !r.question?.includes("/combine"));
    if (waiting.length > 1)
      lines.push("Reply to a photo or answer by number. For one currency, send “all” and its code.");
    if (results.filter(r => r.status === "pending" && !r.approval).length === 2 && !results.some(r=>r.question?.includes("/combine")))
      lines.push("One long receipt? Tap Review as one receipt or send /combine with the currency code.");
  }
  const alert = saved.filter((r) => r.alert).at(-1)?.alert;
  if (alert) lines.push(alert.trim());
  return lines.join("\n");
}

async function sendSummary(env: Env, store: DurableObjectStorage, batch: Batch) {
  // Both uploads may refer to the same draft, e.g. a combined receipt.
  const results = batch.results.filter((r,i,all)=> !r.resumed || all.findIndex(x=>x.messageId===r.messageId)===i);
  const id = Number(env.TELEGRAM_ALLOWED_USER_ID);
  const key = id + ":" + id;
  const conversation = await getConversation(store, key);
  let text = batch.albumReview ?? batchSummary(results);
  if (!batch.albumReview && !batch.separate && !batch.photos[0]?.answer && results.length === 2 && results.every(r => r.status === "pending" && !r.approval && !r.sheetIssue)) {
    const open = await openDrafts(store);
    if (open.length === 2 && open.every(d => results.some(r => r.messageId === d.messageId))) {
      const suggestion = await suggestPair(env, store, open, !!batch.group);
      if (suggestion) {
        for (const result of results) delete result.offer;
        const context = results.some(r => r.resumed) ? "Already open · #" + open[0]!.number + ", #" + open[1]!.number + "\n" : "";
        text = context + suggestion;
      }
    }
  }
  const rows = results.flatMap((r) => r.rows ?? []);
  if (rows.length) {
    conversation.lastSavedRows = rows;
    conversation.lastResult = { kind: "log", summary: text };
  }
  if (!batch.summaryFailures)
    await saveTurn(store, key, conversation, "Submitted " + results.length + " receipts", text);
  const sentIds: number[] = [];
  await sendMessage(env.TELEGRAM_BOT_TOKEN, id, text, {
    throwOnError: true, sentIds,
    buttons: batch.albumReview && results.length === 1 && results[0]?.approval
      ? [[{text:"Save one receipt", callback_data:"approve-photo:"+results[0].approval},
          {text:"Skip", callback_data:"drop-photo:"+results[0].messageId}]]
      : photoButtons(results),
    bold: [text.split("\n")[0]!, "Still open"],
  });
  for (const result of results) {
    if (result.messageId && result.entryIds) await rememberReply(store,
      results.length === 1 ? [result.messageId, ...sentIds] : [result.messageId], result.entryIds);
  }
}

export type ProcessPhoto = (message: Message, run?: PhotoRun) => Promise<void>;

// Bound external calls and memory per invocation. Persist a guard before each
// possible Sheets write. An interrupted alarm must not append the same rows again.
export async function processNextPhoto(env: Env, store: DurableObjectStorage, process: ProcessPhoto) {
  const current = await first(store);
  if (!current) return;
  const [key, batch] = current;
  if (batch.due > Date.now()) return;
  const id = Number(env.TELEGRAM_ALLOWED_USER_ID);
  if (batch.offset === undefined) {
    if (!batch.photos[0]?.answer) await keepEarlierPhoto(store, id);
    const open = await openDrafts(store);
    batch.offset = open.at(-1)?.number ?? 0;
    if (batch.group && batch.photos.length === 2 && !batch.photos.some(p => p.answer)) {
      const marks = await Promise.all(batch.photos.map(p => store.get<{ status: string }>("update:" + p.id)));
      if (marks.every(m => m?.status === "queued")) {
        await sendChatAction(env.TELEGRAM_BOT_TOKEN, id, "typing");
        const review = await prepareAlbum(env, store, batch.photos, open);
        if (review === "separate") batch.separate = true;
        else if (review) {
          batch.albumReview = review.text;
          batch.results = review.drafts.map(({number,messageId,label,pending})=>({
            number,messageId,label,status:"pending",question:pending.question,
            approval:pending.approval,retryRead:pending.retryRead,
          }));
          // An alarm or delivery retry can only repeat the same preview.
          await store.transaction(async tx => {
            for (const draft of review.drafts) await tx.put(draftKey(draft.messageId),draft);
            if (review.choice) await tx.put(choiceKey,review.choice);
            for (const p of batch.photos) await tx.put("update:"+p.id,{status:"done",startedAt:Date.now()});
            await tx.put(key,batch);
          });
        }
      }
    }
  }
  const multi = batch.photos.length > 1 || Boolean(batch.photos[0]?.answer) || batch.offset > 0;
  const photo = batch.albumReview ? undefined : batch.photos[batch.results.length];
  if (photo) {
    const marker = photo.answer ? "answer:" + photo.id + ":" + photo.messageId : "update:" + photo.id;
    const status = (await store.get<{ status: string }>(marker))?.status;
    const queued = photo.answer ? !status : status === "queued";
    const number = photo.answer?.number ?? batch.offset + batch.results.length + 1;
    const run: PhotoRun = { result: { number, messageId: photo.messageId, status: "failed", label: "" } };
    if (queued) {
      if (multi) await sendChatAction(env.TELEGRAM_BOT_TOKEN, id, "typing");
      await store.put(marker, { status: "processing", startedAt: Date.now() });
      const base = { message_id: photo.messageId, from: { id }, chat: { id, type: "private" } };
      if (photo.answer) {
        const draft = await store.get<BatchDraft>(draftKey(photo.messageId));
        if (draft && draft.pending.expiresAt > Date.now() && draft.number === number) {
          run.pending = draft.pending;
          run.result.label = draft.label;
          const action = photo.answer.approval ? "approve-photo:" + photo.answer.approval : undefined;
          await process({ ...base, text: action ? undefined : photo.answer.quote, action }, run);
        }
      } else {
        await process(
          { ...base, caption: photo.caption, photo: [{ file_id: photo.fileId, width: 1, height: 1 }] },
          multi ? run : undefined,
        );
      }
    } else {
      run.result.status = "uncertain";
      if (!multi)
        await sendMessage(
          env.TELEGRAM_BOT_TOKEN,
          id,
          "I couldn’t confirm that receipt. Check the sheet before resending.",
        );
    }
    if (multi && !photo.answer) keepForReview(run,photo.messageId,photo.fileId);
    batch.results.push(run.result);
    batch.due = Date.now() + 250;
    await store.transaction(async (tx) => {
      if (run.pending && run.result.status === "pending")
        await tx.put(draftKey(photo.messageId), {
          number,
          messageId: photo.messageId,
          label: run.result.label,
          pending: run.pending,
        } satisfies BatchDraft);
      else if (photo.answer && run.result.status !== "failed") await tx.delete(draftKey(photo.messageId));
      await tx.put(marker, { status: "done", startedAt: Date.now() });
      await tx.put(key, batch);
    });
  }
  if (batch.albumReview || batch.results.length === batch.photos.length) {
    if (multi) {
      try {
        await sendSummary(env, store, batch);
      } catch {
        // Retry delivery only. Never replay a saved purchase or block subsequent batches forever.
        batch.summaryFailures = (batch.summaryFailures ?? 0) + 1;
        if (batch.summaryFailures < 4) {
          batch.due = Date.now() + 1000 * 2 ** batch.summaryFailures;
          await store.put(key, batch);
          return;
        }
        console.error("Could not deliver receipt summary after retries");
      }
    }
    await store.delete(key);
  }
}
