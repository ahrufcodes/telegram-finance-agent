import { currencyInText, type Currency } from "./currency";
import { formatMoney } from "./format";
import type { ParsedItem } from "./types";

type AmountCandidate = {
  amount: number;
  kind: "k" | "thousand" | "million";
  currencyHint: Currency;
};

const normalizeNumber = (raw: string): number => {
  // Accept "2,5" or "2.5" and "2,000"
  const cleaned = raw.replaceAll(",", "").trim();
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : NaN;
};

const extractAmountCandidates = (text: string): AmountCandidate[] => {
  const candidates: AmountCandidate[] = [];

  const pushCandidate = (amountRaw: string, kind: AmountCandidate["kind"], currencyHint: AmountCandidate["currencyHint"]) => {
    const base = normalizeNumber(amountRaw);
    if (!Number.isFinite(base) || base <= 0) return;
    const multiplier = kind === "million" ? 1_000_000 : 1000;
    candidates.push({ amount: base * multiplier, kind, currencyHint });
  };

  // Examples: "2k", "12K"
  for (const match of text.matchAll(/(\d+(?:[.,]\d+)?)\s*(k)\b/gi)) {
    const idx = match.index ?? 0;
    const amountRaw = match[1] ?? "";
    const snippet = text.slice(Math.max(0, idx - 24), idx + 24);
    const currencyHint = currencyInText(snippet) ?? "RWF";
    pushCandidate(amountRaw, "k", currencyHint);
  }

  // Examples: "2 thousand"
  for (const match of text.matchAll(/(\d+(?:[.,]\d+)?)\s*(thousand)\b/gi)) {
    const idx = match.index ?? 0;
    const amountRaw = match[1] ?? "";
    const snippet = text.slice(Math.max(0, idx - 24), idx + 24);
    const currencyHint = currencyInText(snippet) ?? "RWF";
    pushCandidate(amountRaw, "thousand", currencyHint);
  }

  // Examples: "2 million"
  for (const match of text.matchAll(/(\d+(?:[.,]\d+)?)\s*(million)\b/gi)) {
    const idx = match.index ?? 0;
    const amountRaw = match[1] ?? "";
    const snippet = text.slice(Math.max(0, idx - 24), idx + 24);
    const currencyHint = currencyInText(snippet) ?? "RWF";
    pushCandidate(amountRaw, "million", currencyHint);
  }

  // Sort biggest first so the “million vs k” case becomes obvious.
  candidates.sort((a, b) => b.amount - a.amount);
  return candidates;
};

export const getAmountClarificationQuestion = (
  sourceText: string,
  items: ParsedItem[],
): string | null => {
  if (items.length === 0) return null;
  const candidates = extractAmountCandidates(sourceText);
  if (candidates.length === 0) return null;

  for (const item of items) {
    const currency = item.currency;
    if (!currency) continue;
    const candidateForCurrency = candidates.filter((c) => c.currencyHint === currency);
    if (candidateForCurrency.length === 0) continue;

    const best = candidateForCurrency
      .map((c) => {
        const ratio = item.amount / c.amount;
        return { candidate: c, ratioAbs: Math.abs(Math.log10(Math.max(ratio, 1e-12))) };
      })
      .sort((a, b) => a.ratioAbs - b.ratioAbs)[0]?.candidate;

    if (!best) continue;

    // If the model is off by ~orders of magnitude (k <-> million confusion).
    const ratio = item.amount / best.amount;
    const suspicious = ratio >= 50 || ratio <= 1 / 50;
    if (!suspicious) continue;

    const parsedFmt = formatMoney(item.amount, currency);
    const candidateFmt = formatMoney(best.amount, currency);
    return `I might have heard the amount wrong for "${item.description}". Did you mean ${candidateFmt} (instead of ${parsedFmt})? Reply with the correct amount.`;
  }

  return null;
};
