import { createHash } from "node:crypto";
import data from "cldr-core/supplemental/currencyData.json";
import { currencyInText, parseCurrency, type Currency } from "./currency";

type Period = { _from?: string; _to?: string; _tender?: string };
const regions: Record<string, Array<Record<string, Period | undefined>>> = data.supplemental.currencyData.region;

export type ReceiptDetails = {
  paidTotal?: number;
  freeLines?: number;
  date?: string;
  merchant?: string;
  country?: string;
  countryQuote?: string;
  invoiceDigest?: string;
  partial?: boolean;
  printed: string;
  mark: string;
  location: string;
  clues: string;
  caption: string;
};

export type ReceiptResolution = {
  currency?: Currency;
  country?: string;
  question?: string;
};

export function localDigits(value: string) {
  return value.replace(/[٠-٩۰-۹]/gu, ch => String(ch.charCodeAt(0) % 16))
    .replaceAll("٫", ".").replaceAll("٬", ",");
}

// Keep receipt metadata separate from the caption, item names and addresses elsewhere on the bill.
export function receiptDetails(extraction: string, caption = ""): ReceiptDetails {
  const lines = extraction.split(/\r?\n/).map(line => line.trim().replace(/\*\*/g, ""));
  const field = (key: string) => {
    const matches = lines.filter(line => line.toUpperCase().startsWith(key + ":"));
    return matches.length === 1 ? matches[0]!.slice(key.length + 1).trim() : "";
  };
  const printed = field("RECEIPT_CURRENCY").toUpperCase();
  // Accept an echoed matching code, never a second total or another currency.
  let amount = localDigits(field("PAID_TOTAL")).toUpperCase();
  if (parseCurrency(printed)) {
    if (amount.endsWith(" " + printed)) amount = amount.slice(0, -4).trim();
    else if (amount.startsWith(printed + " ")) amount = amount.slice(4).trim();
  }
  if (/^\d{1,3}(?:,\d{3})+\.\d{1,4}$/.test(amount)) amount = amount.replaceAll(",","");
  else if (/^\d+,\d{1,2}$/.test(amount)) amount = amount.replace(",",".");
  const merchant = field("MERCHANT_NAME");
  const invoice = field("INVOICE_NUMBER").normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
  const invoiceDigest = invoice && !/^(?:none|unknown|n\/?a|unclear|-)$/.test(invoice)
    ? createHash("sha256").update(invoice).digest("hex") : undefined;
  return {
    freeLines: lines.filter(line => /^Item:/i.test(line) && /\bFREE\b/i.test(line) &&
      /(?:^|\s)0(?:[.,]0+)?(?=\s|$)/.test(localDigits(line))).length,
    date: localDigits(field("RECEIPT_DATE")),
    paidTotal: /^\d{1,12}(?:\.\d{1,4})?$/.test(amount) && Number(amount) > 0 ? Number(amount) : undefined,
    merchant: merchant && !/^(unknown|none|n\/a)$/i.test(merchant) ? merchant.slice(0, 60) : undefined,
    invoiceDigest,
    partial: field("RECEIPT_SECTION").toUpperCase() === "PARTIAL",
    printed,
    mark: field("CURRENCY_MARK"),
    country: field("MERCHANT_COUNTRY").toUpperCase(),
    countryQuote: field("COUNTRY_EVIDENCE"),
    location: field("MERCHANT_LOCATION"),
    clues: field("MERCHANT_CLUES"),
    caption,
  };
}

// Keep the invoice number out of chat prompts, the original message column and drafts.
export const withoutInvoice = (text: string) =>
  text.split(/\r?\n/).filter(line => !/^\s*INVOICE_NUMBER:/i.test(line.replace(/\*\*/g, ""))).join("\n");

function localCurrency(country: string, date: string) {
  // Check for multiple legal tenders before filtering by our exchange-rate feed.
  const tenders = new Set<string>();
  for (const entry of regions[country] ?? []) {
    for (const [code, period] of Object.entries(entry)) {
      if (!period || period._tender === "false" || (period._from && date < period._from) || (period._to && date > period._to)) continue;
      tenders.add(code);
    }
  }
  return tenders.size === 1 ? parseCurrency([...tenders][0]) : null;
}

const normalized = (s: string) => s.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
function quoted(quote: string, source: string) {
  const phrase = normalized(quote);
  if (phrase.length < 2 || /^(unknown|none|n\/a|unclear)$/.test(phrase)) return false;
  const text = normalized(source);
  // A short code must stand on its own, e.g. "IN" cannot be quoted from "Singapore".
  if (/^[a-z]{2,3}$/.test(phrase)) return text.split(/[^a-z]+/).includes(phrase);
  return text.includes(phrase);
}

// Only accept a standalone code here. Leave names, negations and corrections to the parser.
export const standaloneCode = (value: string) => parseCurrency(value) && currencyInText(value.trim());

function matchesSymbol(mark: string, currency: Currency) {
  const symbol = new Intl.NumberFormat("en", { style: "currency", currency, currencyDisplay: "narrowSymbol" })
    .formatToParts(1).find(part => part.type === "currency")?.value;
  return symbol && normalized(symbol) === normalized(mark);
}

const askCurrency = { question: "Which currency were you charged in?" };
const askLocation = { question: "Which currency was this in? You can also tell me the shop’s city or country." };

export function resolveReceiptCurrency(
  details: ReceiptDetails, evidence: Record<string, unknown>, date: string, answer = "", previous?: ReceiptResolution,
): ReceiptResolution {
  const { printed, location, clues, mark, caption } = details;
  const { source, confidence } = evidence;
  const quote = typeof evidence.quote === "string" ? evidence.quote.trim() : "";
  const userQuote = quoted(quote, answer) || quoted(quote, caption);
  const direct = standaloneCode(answer || caption);
  if (direct) return { currency: direct };
  if (source === "user_currency" && userQuote) {
    const currency = parseCurrency(evidence.currency);
    const code = parseCurrency(quote);
    return confidence === "high" && currency && (!code || code === currency) ? { currency } : askCurrency;
  }

  // A second clarification may be about the amount or date. Keep an explicit answer,
  // but recheck an inferred country's tender for the newly supplied purchase date.
  if (previous?.currency && !previous.country) return previous;
  const charged = parseCurrency(printed);
  if (charged) return { currency: charged };
  if (printed === "MULTIPLE") return { question: "I see more than one currency. Which one were you charged in?" };
  if (printed !== "NOT_PRINTED" && printed !== "SHARED") return askCurrency;

  let country = typeof evidence.country === "string" ? evidence.country.trim().toUpperCase() : "";
  const branch = details.country && /^[A-Z]{2}$/.test(details.country) && details.countryQuote &&
    (quoted(details.countryQuote, location) || quoted(details.countryQuote, clues)) ? details.country : undefined;
  if (branch && source === "merchant" && confidence === "high" && country && branch !== country) return askLocation;
  if (branch && (!source || source === "none" || source === "unclear" || source === "merchant")) {
    country = branch;
  } else if (previous?.country && (!source || source === "none")) {
    country = previous.country;
  } else {
    const grounded = source === "merchant" ? quoted(quote, location) || quoted(quote, clues)
      : source === "user_location" && userQuote;
    if (!grounded || confidence !== "high") return askLocation;
  }
  if (!/^[A-Z]{2}$/.test(country) || !regions[country]) return askLocation;

  const currency = localCurrency(country, date);
  if (!currency) return askCurrency;
  if (printed === "SHARED" && !mark) return askCurrency;
  if (printed === "SHARED" && !matchesSymbol(mark, currency)) {
    return { question: "The currency symbol doesn’t match the shop’s local currency. Which currency did you pay in?" };
  }
  return { currency, country };
}
