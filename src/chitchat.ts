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
