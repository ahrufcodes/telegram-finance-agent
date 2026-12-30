import { currencyInText } from "./currency";

/** Short non-expense replies (thanks, ok, etc.) — don't treat as logs or clarifications. */

const CHITCHAT_RE =
  /^(thanks|thank you|thx|ty|ok|okay|k|cool|nice|awesome|great|perfect|love it|lovely|got it|noted|sweet|cheers|👍|🙏|❤️)([.!~]*)?$/i;

export const isChitchat = (text: string): boolean => {
  const line = text.trim();
  if (!line || line.length > 40) {
    return false;
  }
  if (/^[\p{Emoji_Presentation}\p{Extended_Pictographic}\s]+$/u.test(line) && line.length <= 12) {
    return true;
  }
  return CHITCHAT_RE.test(line);
};

export const hasExplicitCurrency = (text: string): boolean =>
  currencyInText(text) !== null;

export const looksLikeTransfer = (text: string): boolean =>
  /\b(sent|send|transfer|gave|give|paid|pay)\b/i.test(text);

/** An optional payment detail, as distinct from "how much did you pay?" */
export function asksForPaymentMethod(message: string): boolean {
  const prompt = message.toLowerCase().replace(/\s+/g, " ");
  if (!/[?؟]|\b(?:which|what|how|specify|confirm|tell me|let me know|provide)\b/.test(prompt)) return false;
  return /\b(?:payment (?:method|mode|type)|(?:method|mode|form|means) of payment|how (?:did you pay|was (?:it|this|that|the .{1,30}) paid|did you settle))\b/.test(prompt) ||
    /\b(?:cash|card|momo|mobile money|bank transfer)\b.{0,24}\b(?:cash|card|momo|mobile money|bank transfer)\b/.test(prompt) ||
    /\b(?:did you (?:pay|use)|was (?:it|this|that)) (?:in |by |via |with |a |your )*(?:cash|card|momo|mobile money|bank transfer)\b/.test(prompt);
}
