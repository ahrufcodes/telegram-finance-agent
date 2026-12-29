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
