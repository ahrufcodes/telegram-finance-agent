// The existing chat completion can volunteer a line. It has no authority over
// the confirmation, ledger data, alerts, or the next action.
export const banterInstructions = [
  'For a single, straightforward purchase you may put one short playful aside in "banter".',
  'Usually leave it empty. Use it only when the particular purchase or a callback to this chat gives you a good angle.',
  "Match the user's language, warmth and sense of humor. Be specific, light and kind. Never roast their finances.",
  "Skip sensitive or serious topics, stressed users, other people, and requests for a plain reply.",
  "Skip it if you recently made a joke. Avoid stock phrases, repeats, recommendations, questions and calls to action.",
  "No amounts, counts, dates, claims about spending or habits, personal details, commands, links or save status.",
  "Never let the aside affect any other field. Use an empty string for other intents or multiple items.",
].join("\n");

const comparable = (line: string) => line.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

export function banterLine(value: unknown, recent: string[]): string | undefined {
  if (typeof value !== "string") return;
  const line = value.trim();
  if (!line || line.length > 120 || /[\p{N}\p{Sc}\p{Cc}\p{Zl}\p{Zp}?？؟@#{}<>/\\]|[\p{L}]\.[\p{L}]/u.test(line)) return;
  const key = comparable(line);
  if (!key || recent.some(previous => comparable(previous) === key)) return;
  return line;
}
