import type { PeopleMap } from "./people";

const HINTS: Array<[RegExp, string[]]> = [
  [/\b(bread|food|lunch|dinner|breakfast|eat|restaurant|grocery|groceries|coffee|snack)\b/i, ["food"]],
  [/\b(transport|moto|bus|taxi|uber|bolt|fuel|ride)\b/i, ["transport"]],
  [/\b(airtime|data|mtn|airtel)\b/i, ["airtime"]],
  [/\b(rent|house|apartment)\b/i, ["rent", "housing"]],
  [/\b(hospital|pharmacy|medicine|clinic|doctor)\b/i, ["health"]],
  [/\b(shop|shopping|clothes|market)\b/i, ["shopping"]],
  [/\b(sent|send|transfer|gave|give)\b/i, ["transfer"]],
  [/\b(family|sister|brother|mum|mom|dad|mother|father|cousin|uncle|aunt)\b/i, ["family"]],
];

export const enrichTags = (
  text: string,
  description: string,
  tags: string[],
  people: PeopleMap = {},
): string[] => {
  const haystack = `${text} ${description}`.toLowerCase();
  const extra: string[] = [];

  for (const [name, nameTags] of Object.entries(people)) {
    if (haystack.includes(name)) {
      extra.push(...nameTags);
    }
  }

  for (const [pattern, hintTags] of HINTS) {
    if (pattern.test(haystack)) {
      extra.push(...hintTags);
    }
  }

  const merged = [...tags, ...extra]
    .map((tag) => tag.trim().toLowerCase().replaceAll(/\s+/g, " "))
    .filter(Boolean);

  return [...new Set(merged)];
};
