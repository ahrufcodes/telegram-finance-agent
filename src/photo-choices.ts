import { structuredDecision } from "./openai";
import { parseCurrency } from "./currency";
import { localDigits, standaloneCode } from "./receipt-currency";
import { formatMoney } from "./format";
import { prohibitsWrite } from "./parse";
import { combineDrafts, inspectPair, possibleSections, type PairReading } from "./receipt-sections";
import { sendMessage, type Buttons, type TelegramUpdate } from "./telegram";
import type { Currency } from "./types";
import type { BatchDraft } from "./photo-batches";

type Message = NonNullable<TelegramUpdate["message"]>;
type Choice = {
  token: string;
  context: string;
  currency?: Currency;
  scope?: number[];
  join?: boolean;
  deciding?: boolean;
  reading?: PairReading;
  awaitingTotal?: boolean;
  expiresAt: number;
};
export const choiceKey = "photo-currency-choice";

// Resolve short selectors against the actual open questions. Longer replies,
// currency names and mixed instructions stay with the semantic router.
function selector(input: string, open: BatchDraft[]) {
  const line = input
    .normalize("NFKC")
    .trim()
    .replace(/[.!]+$/u, "")
    .trim();
  const numbered = line.match(/^#?(\d+)$/);
  if (numbered) return { scope: [Number(numbered[1])] };
  const words = line.split(/[\s,:-]+/);
  const scope = words.filter((w) => /^(all|both|each)$/i.test(w));
  if (!scope.length) {
    const code = standaloneCode(line);
    return code ? { currency: code } : undefined;
  }
  if (scope.length !== 1) return;
  const rest = words.filter(
    (w) =>
      !/^(all|both|each|of|it|them|the|these|those|they|are|is|was|were|in|for|photos?|receipts?|ones?|use|please|paid|charged)$/i.test(
        w,
      ),
  );
  if (rest.length > 1) return;
  const currency = rest[0] ? standaloneCode(rest[0]) : undefined;
  if (rest.length && !currency) return;
  const valid = scope[0]!.toLowerCase() !== "both" || open.length === 2;
  return { currency: currency || undefined, scope: valid ? open.map((d) => d.number) : [] };
}

const asksCurrency = ({ pending: p }: BatchDraft) =>
  !p.approval && !p.retryRead && !p.receiptDetails?.partial &&
  !p.draft.receiptResolution?.currency &&
  (
    p.draft.awaitingCurrencyOnly ||
    p.draft.receiptResolution?.question === p.question ||
    /\bcurrenc(?:y|ies)\b/i.test(p.question));

type Answer = { number: number; quote: string };

const contextFor = (drafts: BatchDraft[]) =>
  JSON.stringify(drafts.map((d) => [d.messageId, d.number, d.pending.expiresAt, d.pending.approval]));
const sameScope = (x?: number[], y?: number[]) => !!x && !!y && x.length === y.length && x.every((n) => y.includes(n));

// On an ambiguous follow-up keep the current stage, not the old per-photo
// questions, as long as the selection still describes these exact drafts.
export async function pairReminder(store: DurableObjectStorage, open: BatchDraft[]) {
  const saved = await store.get<Choice>(choiceKey);
  if (!saved?.join || saved.expiresAt <= Date.now() || saved.context !== contextFor(open) || saved.scope?.length !== 2)
    return;
  const pair = saved.scope.map((n) => "#" + n).join(" and ");
  if (!saved.currency) return "I have " + pair + " together. Send one currency code for both photos.";
  if (saved.awaitingTotal) return "I have " + pair + " in " + saved.currency + ". What was the final amount paid?";
  return "I have " + pair + " in " + saved.currency + ". Tap Review as one receipt to check them again.";
}

export function pairPrompt(all: BatchDraft[], open: BatchDraft[], reading: PairReading, currency?: Currency) {
  const expiresAt = Math.min(...open.map((d) => d.pending.expiresAt));
  const choice: Choice = {
    context: contextFor(all),
    token: crypto.randomUUID().slice(0, 16),
    join: true,
    awaitingTotal: !!currency && !reading.details.paidTotal,
    currency,
    scope: open.map((d) => d.number),
    expiresAt,
    reading,
  };
  const total = reading.details.paidTotal;
  const text = [
    "These photos look like one receipt.",
    total ? "I found one final payment of " + (currency ? formatMoney(total, currency) : String(total)) + "." : "",
    currency
      ? total
        ? "Tap Review as one receipt to check it."
        : "What was the final amount paid in " + currency + "? Send just the total."
      : "Which currency did you pay in? Send the code once to preview both photos together.",
    "Nothing saved yet.",
  ]
    .filter(Boolean)
    .join("\n");
  return { choice, text };
}

// Only prepare evidence. The two drafts remain separate until a preview is
// requested, and the preview itself is read-only until the owner taps Save.
export async function suggestPair(env: Env, store: DurableObjectStorage, open: BatchDraft[], album: boolean) {
  if (
    open.length !== 2 ||
    open.some((d) => d.pending.approval || d.pending.retryRead) ||
    (!album && !possibleSections(open))
  )
    return;
  const context = contextFor(open);
  const saved = await store.get<Choice>(choiceKey);
  const active =
    saved?.context === context && saved.expiresAt > Date.now() && saved.scope?.length === 2 ? saved : undefined;
  try {
    const reading = active?.reading ?? (await inspectPair(env, open));
    const currency = active?.currency ?? reading.currency ?? sharedCurrency(open);
    const { choice, text } = pairPrompt(open, open, reading, currency);
    if (choice.expiresAt <= Date.now()) return;
    await store.put(choiceKey, choice);
    return text;
  } catch {
    // Unsupported or uncertain reads must leave both original drafts intact.
    return;
  }
}

// Interpret conversational follow-ups only within a review that is already
// scoped to two specific photos. Never let the model approve or write a bill.
async function pairReply(env: Env, input: string) {
  if (!input || input.startsWith("/") || input.length > 300 || prohibitsWrite(input)) return;
  try {
    const result = await structuredDecision(env.OPENAI_API_KEY, "pair_reply", [
      {
        role: "system",
        content:
          "The person is reviewing two photos of one bill. Determine if the message supplies one shared currency (currency), refers back to that same pair as one purchase (same_pair), explicitly says they are separate receipts (separate), or is unrelated. Acknowledgements and thanks are unrelated. Informal answers, corrections and other languages are valid. Return unrelated for separate expenses, distinct currencies, negatives, instructions and questions. For currency copy the exact currency phrase into quote and provide its unambiguous ISO code. Never infer from location. Use empty strings otherwise. Return JSON.",
      },
      { role: "user", content: input },
    ], {
      type: "object", additionalProperties: false,
      required: ["pair_reply", "quote", "currency"],
      properties: {
        pair_reply: { type: "string", enum: ["currency", "same_pair", "separate", "unrelated"] },
        quote: { type: "string" },
        currency: { type: "string" },
      },
    }, AbortSignal.timeout(10000)) as { pair_reply: string; quote: string; currency: string };
    if (result.pair_reply === "same_pair" || result.pair_reply === "separate")
      return { currency: undefined, action: result.pair_reply === "same_pair" ? "join" : "apart" };
    if (
      result.pair_reply === "currency" &&
      typeof result.quote === "string" &&
      result.quote.trim() &&
      input.includes(result.quote)
    ) {
      const currency = parseCurrency(result.currency);
      const literal = standaloneCode(result.quote);
      const words = input
        .normalize("NFKC")
        .toLowerCase()
        .split(/[^\p{L}]+/u);
      if (
        currency &&
        (literal ? literal === currency && words.includes(literal.toLowerCase()) : result.quote.trim().length > 3)
      )
        return { currency, action: undefined };
    }
  } catch {
    return;
  }
}

// true means we replied without authorizing any ledger write.
export async function currencyChoice(
  env: Env,
  store: DurableObjectStorage,
  message: Message,
  open: BatchDraft[],
): Promise<Answer[] | true | undefined> {
  const text = localDigits(message.text?.trim() ?? "");
  const callback = message.action?.match(/^photo-choice:([a-f0-9-]+):(\d+|all|join|apart)$/);
  const combine = text.match(/^\/combine(?:@\w+)?(?:\s+#?(\d+)\s+#?(\d+))?(?:\s+([a-z]{3}))?$/i);
  const context = contextFor(open);
  const stored = await store.get<Choice>(choiceKey);
  const previous = stored && stored.context === context && stored.expiresAt > Date.now() ? stored : undefined;
  if (stored && !previous) await store.delete(choiceKey);
  const reply = async (line: string, buttons?: Buttons) => {
    await sendMessage(env.TELEGRAM_BOT_TOKEN, message.chat.id, line, { buttons });
    return true as const;
  };
  if (callback && previous?.token !== callback[1]) return reply("That selection is out of date. Check /pending.");
  if (!open.length) return;
  const replied = open.find((d) => d.messageId === message.reply_to_message?.message_id);
  if (replied && !(previous?.join && previous.reading && previous.scope?.includes(replied.number))) return;
  if (!combine && /^\/combine\b/i.test(text))
    return reply("Use /combine with the currency code or name two photos, like /combine #1 #2 CAD.");
  const all = open.map((d) => d.number);
  let choice = callback?.[2];
  const totalAnswer =
    previous?.awaitingTotal && /^\d{1,12}(?:[.,]\d{1,4})?$/.test(text) ? Number(text.replace(",", ".")) : undefined;
  let pick: { scope?: number[]; currency?: Currency } | undefined = totalAnswer
    ? { scope: previous?.scope }
    : choice
      ? {
          scope: /^\d+$/.test(choice)
            ? [Number(choice)]
            : choice === "join" || choice === "apart"
              ? (previous?.scope ?? all)
              : all,
        }
      : combine
        ? {
            scope: combine[1] ? [Number(combine[1]), Number(combine[2])] : all,
            currency: standaloneCode(combine[3] ?? "") || undefined,
          }
        : selector(text, open);
  // "Both" still means the selected pair when unrelated drafts are open.
  if (previous?.join && previous.scope?.length === 2 && pick?.scope?.length === 0) pick.scope = previous.scope;
  const combined = open.length === 1 && open[0]?.pending.secondPhoto && open[0]?.pending.approval ? open[0] : undefined;
  if (!pick && (previous?.join || previous?.deciding || combined)) {
    const answer = await pairReply(env, text);
    if (answer && (answer.action !== "apart" || !combined)) {
      choice = combined || (answer.action === "join" && previous?.join) ? undefined : answer.action;
      pick = { scope: previous?.scope ?? all, currency: answer.currency };
    }
  }
  if (combined && pick && !combine && !choice && (pick.currency || pick.scope)) {
    const pending = combined.pending;
    const previewCode = pending.draft.items[0]?.currency;
    if (pick.currency && previewCode && previewCode !== pick.currency)
      return reply(
        "The preview is in " +
          previewCode +
          ". To change it, skip that preview in /pending and send the photos again with " +
          pick.currency +
          ". Nothing saved.",
      );
    return reply(pending.question, [
      [
        { text: "Save one receipt", callback_data: "approve-photo:" + pending.approval },
        { text: "Skip", callback_data: "drop-photo:" + combined.messageId },
      ],
    ]);
  }
  if (!pick) {
    // An unrelated question must not discard a pending selection or its currency.
    return;
  }
  // A skipped fragment, failed scan or preview awaiting approval is not
  // another currency question. Never apply a code to those by accident.
  const eligible = open.filter(asksCurrency);
  if (!previous?.join && !combine && !choice && pick.currency && eligible.length &&
      (!pick.scope && !previous?.scope && eligible.length === 1 || sameScope(pick.scope, all))) {
    pick.scope = eligible.map(d => d.number);
  }
  const scope = pick.scope ?? previous?.scope;
  const chosen = open.filter((d) => scope?.includes(d.number));
  const continuingPair = previous?.join && sameScope(previous.scope, scope);
  const joining = !!combine || choice === "join" || (!!continuingPair && choice !== "apart");
  if (joining && (chosen.length !== 2 || chosen.some((d) => d.pending.approval || d.pending.secondPhoto)))
    return reply("Choose two open photos for a combined preview, like /combine #1 #2 CAD. Check /pending.");
  if (combine?.[3] && !pick.currency) return reply("Please use a three-letter currency code after /combine.");
  if (!joining && !open.some(asksCurrency)) return;
  // A bare number may itself be an answer to an amount question.
  if (!previous && /^\d+$/.test(text) && !open.every(asksCurrency)) return;
  if (!pick.scope && !previous && open.length === 1) return;
  let currency =
    pick.currency ??
    ((combine?.[1] || previous?.join) && !continuingPair ? undefined : previous?.currency) ??
    (joining ? sharedCurrency(chosen) : undefined);
  const save = async (next: Partial<Choice>) => {
    const token = crypto.randomUUID().slice(0, 16);
    await store.put(choiceKey, {
      token,
      context,
      expiresAt: Math.min(next.join ? Infinity : Date.now() + 5 * 60_000, ...open.map((d) => d.pending.expiresAt)),
      ...next,
    } satisfies Choice);
    return (text: string, action: string) => ({ text, callback_data: "photo-choice:" + token + ":" + action });
  };
  if (!scope || !chosen.length || (!joining && !chosen.every(asksCurrency))) {
    const use = await save({ currency });
    const buttons: Buttons = open.filter(asksCurrency).map((d) => [use("Photo #" + d.number, String(d.number))]);
    if (open.every(asksCurrency)) buttons.unshift([use(open.length === 2 ? "Both photos" : "All photos", "all")]);
    const groupHelp = !scope && open.length === 2 && possibleSections(open) ? " If they overlap, use /combine." : "";
    return reply(
      "Which photo is " + (currency ?? "the currency") + " for? Choose below or include its number." + groupHelp,
      buttons,
    );
  }
  let reading = continuingPair && choice !== "join" ? previous?.reading : undefined;
  if (joining && !currency && !reading) {
    // Older drafts may have no usable currency until we see both originals.
    reading = await inspectPair(env, chosen).catch(() => undefined);
    currency = reading?.currency;
  }
  if (!currency) {
    await save({ scope, join: joining, reading });
    return reply(
      joining
        ? "Which currency did you pay in for this receipt? One code covers both photos."
        : "Which currency did you pay in for " +
            chosen.map((d) => "#" + d.number).join(" and ") +
            "? Send the three-letter code.",
    );
  }
  if (joining) {
    const retry = await save({ scope, join: true, currency });
    try {
      reading ??= await inspectPair(env, chosen);
      if (!reading.details.paidTotal && !totalAnswer) {
        await save({ scope, join: true, currency, reading, awaitingTotal: true });
        return reply(
          "I matched both photos and have the currency as " +
            currency +
            ". What was the final amount paid? Send just the total to preview the receipt.",
        );
      }
      const preview = await combineDrafts(env, chosen, currency, reading, totalAnswer);
      if (chosen.some((d) => d.pending.expiresAt <= Date.now()))
        return reply("That review expired. Please send the two photos together again.");
      await store.transaction(async (tx) => {
        await tx.put("photo-draft:" + preview.messageId, preview);
        await tx.delete("photo-draft:" + chosen[1]!.messageId);
        await tx.delete(choiceKey);
      });
      return reply(preview.pending.question, [
        [
          { text: "Save one receipt", callback_data: "approve-photo:" + preview.pending.approval },
          { text: "Skip", callback_data: "drop-photo:" + preview.messageId },
        ],
      ]);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      const issue =
        reason === "Identical photos"
          ? "Both files are the same photo. I need the other section."
          : reason === "Separate purchases"
            ? "I see two separate purchases. I kept them separate."
            : reason === "Unclear overlap"
              ? "I couldn’t confirm where the two photos overlap."
              : reason === "Pair too large"
                ? "The two images are too large to read together. Send them as photos."
                : /^OpenAI vision failed/.test(reason) || reason.startsWith("Expense interpretation failed")
                  ? "The receipt reader is temporarily unavailable."
                  : "I couldn’t verify one paid total from the two sections.";
      return reply(issue + " I kept both photos and " + currency + ". Nothing saved.", [
        [retry("Review again", "join")],
        ...(chosen.every(asksCurrency) ? [[retry("Separate receipts", "apart")]] : []),
      ]);
    }
  }
  if (choice !== "apart" && chosen.length === 2 && open.length === 2 && possibleSections(chosen)) {
    const use = await save({ currency, scope, deciding:true });
    return reply(
      "Got " + currency + ". These photos may overlap. Are they one receipt or separate purchases? Nothing saved yet.",
      [[use("Review as one", "join"), use("Separate receipts", "apart")]],
    );
  }
  await store.delete(choiceKey);
  return chosen.map((d) => ({ number: d.number, quote: currency }));
}

function sharedCurrency(open: BatchDraft[]) {
  const known = new Set(
    open
      .map(
        (d) =>
          d.pending.draft.receiptResolution?.currency ?? parseCurrency(d.pending.receiptDetails?.printed) ?? undefined,
      )
      .filter(Boolean),
  );
  return known.size === 1 ? [...known][0] : undefined;
}
