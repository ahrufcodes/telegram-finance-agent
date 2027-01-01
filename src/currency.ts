// Currency codes returned by the USD exchange-rate feed. A quote is still
// required at conversion time because individual rates can be unavailable.
export const CURRENCIES = [
  "AED", "AFN", "ALL", "AMD", "ANG", "AOA", "ARS", "AUD", "AWG", "AZN", "BAM", "BBD",
  "BDT", "BGN", "BHD", "BIF", "BMD", "BND", "BOB", "BRL", "BSD", "BTN", "BWP", "BYN",
  "BZD", "CAD", "CDF", "CHF", "CLF", "CLP", "CNH", "CNY", "COP", "CRC", "CUP", "CVE",
  "CZK", "DJF", "DKK", "DOP", "DZD", "EGP", "ERN", "ETB", "EUR", "FJD", "FKP", "FOK",
  "GBP", "GEL", "GGP", "GHS", "GIP", "GMD", "GNF", "GTQ", "GYD", "HKD", "HNL", "HRK",
  "HTG", "HUF", "IDR", "ILS", "IMP", "INR", "IQD", "IRR", "ISK", "JEP", "JMD", "JOD",
  "JPY", "KES", "KGS", "KHR", "KID", "KMF", "KRW", "KWD", "KYD", "KZT", "LAK", "LBP",
  "LKR", "LRD", "LSL", "LYD", "MAD", "MDL", "MGA", "MKD", "MMK", "MNT", "MOP", "MRU",
  "MUR", "MVR", "MWK", "MXN", "MYR", "MZN", "NAD", "NGN", "NIO", "NOK", "NPR", "NZD",
  "OMR", "PAB", "PEN", "PGK", "PHP", "PKR", "PLN", "PYG", "QAR", "RON", "RSD", "RUB",
  "RWF", "SAR", "SBD", "SCR", "SDG", "SEK", "SGD", "SHP", "SLE", "SLL", "SOS", "SRD",
  "SSP", "STN", "SYP", "SZL", "THB", "TJS", "TMT", "TND", "TOP", "TRY", "TTD", "TVD",
  "TWD", "TZS", "UAH", "UGX", "USD", "UYU", "UZS", "VES", "VND", "VUV", "WST", "XAF",
  "XCD", "XCG", "XDR", "XOF", "XPF", "YER", "ZAR", "ZMW", "ZWG", "ZWL",
] as const;

export type Currency = typeof CURRENCIES[number];
const codes: ReadonlySet<string> = new Set(CURRENCIES);

export function parseCurrency(value: unknown): Currency | null {
  const code = typeof value === "string" ? value.trim().toUpperCase() : "";
  return codes.has(code) ? code as Currency : null;
}

export const isReportingCurrency = (currency: Currency) =>
  currency === "RWF" || currency === "NGN" || currency === "USD";

// Explicit hints for short clarification replies and spoken amount checks.
// Require uppercase for codes that are also common English words.
export function currencyInText(text: string): Currency | null {
  const aliases: [RegExp, Currency][] = [
    [/\bsaudi\s+ri?y?als?\b|\bsr(?=\b|\d)|ر\s*\.\s*س|ريال سعودي|\u20c1/i, "SAR"],
    [/\b(?:uae|emirati) dirhams?\b/i, "AED"],
    [/€|\beuros?\b/i, "EUR"],
    [/£|\b(?:pounds? sterling|british pounds?)\b/i, "GBP"],
    [/₦|\bnaira\b/i, "NGN"],
    [/\b(?:frw|francs?)\b/i, "RWF"],
    [/\$|\b(?:dollars?|bucks?)\b/i, "USD"],
  ];
  for (const match of text.matchAll(/(?<![a-z])([a-z]{3})(?![a-z])/gi)) {
    const token = match[1]!;
    if (/^(all|try|top|pen|mad|cup|cop|kid|gel|sos|imp|bob|bam|ang|rub)$/i.test(token) && token !== token.toUpperCase()) continue;
    const code = parseCurrency(token);
    if (code) return code;
  }
  return aliases.find(([pattern]) => pattern.test(text))?.[1] ?? null;
}

// Date and place alone cannot settle a shared currency name outside a
// configured trip. Build the vocabulary from the same supported codes as FX.
type NamedUnit = { code: Currency; name: string; unit: string };
let vocabulary: NamedUnit[] | undefined;
const words = (s: string) => s.toLowerCase().normalize("NFKD")
  .replace(/\p{Diacritic}/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

function currencyNames() {
  if (vocabulary) return vocabulary;
  vocabulary = ["en", "ar"].flatMap(locale => {
    const labels = new Intl.DisplayNames([locale], { type:"currency", fallback:"none" });
    return CURRENCIES.flatMap(code => {
      const name = words(labels.of(code) ?? "");
      if (!name || name === code.toLowerCase()) return [];
      const unit = name.split(" ").at(locale === "ar" ? 0 : -1)!;
      return [{code,name,unit}];
    });
  });
  return vocabulary;
}

export function paymentName(input: string) {
  const text = " " + words(input) + " ";
  const has = (name: string) => text.includes(" " + name + " ") || text.includes(" " + name + "s ");
  // A full local name is evidence for the model. For a correction or
  // several alternative codes, leave the selection to the contextual parser.
  if (text.trim().split(" ").some(token => parseCurrency(token) && currencyInText(token))) return;
  const matches = currencyNames().filter(n => n.name.includes(" ") && has(n.name));
  if (matches.length) return { named: [...new Set(matches.map(n => n.code))], shared: [] as Currency[] };
  // Only apply the shared-name guard to a bare unit immediately following
  // an amount. Preserve explicit ISO codes and established currency aliases.
  if (currencyInText(input)) return;
  const units = [...text.matchAll(/\p{N}+\s+(\p{L}+)/gu)].map(m => m[1]!);
  if (units.length !== 1) return;
  const shared = currencyNames().filter(n => n.unit === units[0] || n.unit + "s" === units[0]);
  const codes = [...new Set(shared.map(n => n.code))];
  if (codes.length > 1) return {named: [] as Currency[], shared: codes};
}
