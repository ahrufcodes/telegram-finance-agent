import { parseCurrency } from "./currency";
import { standaloneCode } from "./receipt-currency";
import { combineDrafts, possibleSections } from "./receipt-sections";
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
  !p.approval &&
  !p.draft.receiptResolution?.currency &&
  (p.receiptDetails?.partial ||
    p.draft.awaitingCurrencyOnly ||
    p.draft.receiptResolution?.question === p.question ||
    /\bcurrenc(?:y|ies)\b/i.test(p.question));

type Answer = { number: number; quote: string };

// true means we replied without authorizing any ledger write.
export async function currencyChoice(
  env: Env,
  store: DurableObjectStorage,
  message: Message,
  open: BatchDraft[],
): Promise<Answer[] | true | undefined> {
  const text = message.text?.trim() ?? "";
  const callback = message.action?.match(/^photo-choice:([a-f0-9-]+):(\d+|all|join|apart)$/);
  const combine = text.match(/^\/combine(?:@\w+)?(?:\s+#?(\d+)\s+#?(\d+))?(?:\s+([a-z]{3}))?$/i);
  const context = JSON.stringify(open.map((d) => [d.messageId, d.number, d.pending.expiresAt, d.pending.approval]));
  const stored = await store.get<Choice>(choiceKey);
  const previous = stored && stored.context === context && stored.expiresAt > Date.now() ? stored : undefined;
  const reply = async (line: string, buttons?: Buttons) => {
    await sendMessage(env.TELEGRAM_BOT_TOKEN, message.chat.id, line, { buttons });
    return true as const;
  };
  if (callback && previous?.token !== callback[1]) return reply("That selection is out of date. Check /pending.");
  if (
    !open.length ||
    (message.reply_to_message && open.some((d) => d.messageId === message.reply_to_message?.message_id))
  )
    return;
  if (!combine && /^\/combine\b/i.test(text))
    return reply("Use /combine with the currency code or name two photos, like /combine #1 #2 CAD.");
  const all = open.map((d) => d.number);
  const choice = callback?.[2];
  const pick = choice
    ? { scope: /^\d+$/.test(choice) ? [Number(choice)] : all }
    : combine
      ? {
          scope: combine[1] ? [Number(combine[1]), Number(combine[2])] : all,
          currency: standaloneCode(combine[3] ?? "") || undefined,
        }
      : selector(text, open);
  if (!pick) {
    if (stored && text && !text.startsWith("/")) await store.delete(choiceKey);
    return;
  }
  const joining = !!combine || choice === "join" || (previous?.join && !pick.scope);
  const scope = pick.scope ?? previous?.scope;
  const chosen = open.filter((d) => scope?.includes(d.number));
  if (joining && (chosen.length !== 2 || chosen.some((d) => d.pending.approval || d.pending.secondPhoto)))
    return reply("Choose two open photos for a combined preview, like /combine #1 #2 CAD. Check /pending.");
  if (combine?.[3] && !pick.currency) return reply("Please use a three-letter currency code after /combine.");
  if (!joining && !open.some(asksCurrency)) return;
  // A bare number may itself be an answer to an amount question.
  if (!previous && /^\d+$/.test(text) && !open.every(asksCurrency)) return;
  if (!pick.scope && !previous && open.length === 1) return;
  const currency =
    pick.currency ?? (combine?.[1] ? undefined : previous?.currency) ?? (joining ? sharedCurrency(chosen) : undefined);
  const save = async (next: Partial<Choice>) => {
    const token = crypto.randomUUID().slice(0, 16);
    await store.put(choiceKey, {
      token,
      context,
      expiresAt: Math.min(Date.now() + 5 * 60_000, ...open.map((d) => d.pending.expiresAt)),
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
  if (!currency) {
    await save({ scope, join: joining });
    return reply(
      "Which currency did you pay in for " +
        chosen.map((d) => "#" + d.number).join(" and ") +
        "? Send the three-letter code.",
    );
  }
  if (joining) {
    try {
      const preview = await combineDrafts(env, chosen, currency);
      if (preview.pending.expiresAt <= Date.now()) throw Error("Expired pair");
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
        reason === "Conflicting receipts"
          ? "The two photos have conflicting details."
          : reason === "Missing final charge"
            ? "I couldn’t find the final amount paid."
            : reason.startsWith("Cohere vision failed") || reason.startsWith("Expense interpretation failed")
              ? "The receipt reader is unavailable. Try /combine again shortly."
              : "I couldn’t verify one paid total from those photos.";
      return reply(issue + " Nothing saved. Check /pending.");
    }
  }
  if (choice !== "apart" && chosen.length === 2 && open.length === 2 && possibleSections(chosen)) {
    const use = await save({ currency, scope });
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
