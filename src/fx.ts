import { fetchRead } from "./read-retry";
import type { Currency, FxRates } from "./types";

const TZ = "Africa/Kigali";
const FX_URL = "https://open.er-api.com/v6/latest/USD";
const FX_SOURCE = "https://www.exchangerate-api.com";

export const todayInKigali = (): string => {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
};

/** Human-friendly log timestamp for the sheet, e.g. "19 Aug 2026, 4:33 PM". */
export const nowInKigaliFriendly = (): string => {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TZ,
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(new Date());

  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";

  const period = get("dayPeriod").toUpperCase();
  return `${get("day")} ${get("month")} ${get("year")}, ${get("hour")}:${get("minute")} ${period}`;
};

type OpenErResponse = {
  result?: string;
  rates?: Record<string, number>;
  time_last_update_utc?: string;
};

export const getDailyFx = async (kv: KVNamespace): Promise<FxRates> => {
  const day = todayInKigali();
  const cacheKey = `fx:v2:${day}`;
  const cached = await kv.get(cacheKey, "json");
  if (cached && typeof cached === "object") {
    const fx = cached as FxRates;
    if (fx.fxDate === day && validRate(fx.rwfPerUsd) && validRate(fx.ngnPerUsd) &&
        fx.rates && typeof fx.rates === "object") return fx;
  }

  const response = await fetchRead(FX_URL, {}, 12000);
  if (!response.ok) {
    throw new Error(`FX fetch failed (${response.status})`);
  }

  const body = (await response.json()) as OpenErResponse;
  const rwfPerUsd = body.rates?.RWF;
  const ngnPerUsd = body.rates?.NGN;
  if (!validRate(rwfPerUsd) || !validRate(ngnPerUsd)) {
    throw new Error("FX response missing RWF or NGN");
  }

  const rates: FxRates = {
    rates: body.rates,
    rwfPerUsd,
    ngnPerUsd,
    fxDate: day,
    source: FX_SOURCE,
  };

  await kv.put(cacheKey, JSON.stringify(rates), { expirationTtl: 60 * 60 * 36 });
  return rates;
};

const validRate = (rate: unknown): rate is number =>
  typeof rate === "number" && Number.isFinite(rate) && rate > 0;

export function ratePerUsd(currency: Currency, fx: FxRates): number | undefined {
  const rate = currency === "USD" ? 1 : currency === "RWF" ? fx.rwfPerUsd :
    currency === "NGN" ? fx.ngnPerUsd : fx.rates?.[currency];
  return validRate(rate) ? rate : undefined;
}

export const convertAmounts = (
  amount: number,
  currency: Currency,
  fx: FxRates,
): { amountRwf: number; amountNgn: number; amountUsd: number } => {
  const rate = ratePerUsd(currency, fx);
  if (rate === undefined) throw new Error(`No exchange rate available for ${currency}`);
  const usd = amount / rate;
  return {
    amountUsd: round(usd, 2),
    amountRwf: round(currency === "RWF" ? amount : usd * fx.rwfPerUsd, 0),
    amountNgn: round(currency === "NGN" ? amount : usd * fx.ngnPerUsd, 2),
  };
};

const round = (value: number, digits: number): number => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};
