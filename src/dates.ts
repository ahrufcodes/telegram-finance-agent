import type { ExpenseQuery } from "./types";
const TZ = "Africa/Kigali";

export const isIsoDate = (value: unknown): value is string => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

const formatDay = (date: Date): string =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);

/** Google Sheets / Excel day-0 is 1899-12-30 (UTC). */
const SHEETS_EPOCH_UTC_MS = Date.UTC(1899, 11, 30);

/**
 * Normalize a Sheets date cell to YYYY-MM-DD.
 * UNFORMATTED_VALUE returns serials (e.g. 46256); formatted reads return strings.
 */
export const sheetDateCellToIso = (value: unknown): string => {
  if (value == null || value === "") {
    return "";
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const day = Math.floor(value);
    return formatDay(new Date(SHEETS_EPOCH_UTC_MS + day * 86_400_000));
  }
  const raw = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
    return raw.slice(0, 10);
  }
  // Rare: serial returned as a plain string from a prior buggy write-back
  if (/^\d{4,6}(\.\d+)?$/.test(raw)) {
    const serial = Number(raw);
    if (Number.isFinite(serial) && serial > 20_000 && serial < 80_000) {
      const day = Math.floor(serial);
      return formatDay(new Date(SHEETS_EPOCH_UTC_MS + day * 86_400_000));
    }
  }
  return raw;
};

/** Calendar day in Kigali shifted by whole days from today. */
export const kigaliDayOffset = (daysAgo: number): string => {
  // Approximate with UTC noon shift then format in Kigali — good enough for expense dating.
  const now = new Date();
  const shifted = new Date(now.getTime() - daysAgo * 24 * 60 * 60 * 1000);
  return formatDay(shifted);
};

/** 0 = Sunday … 6 = Saturday in Africa/Kigali. */
export const kigaliWeekday = (): number => {
  const label = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    weekday: "short",
  }).format(new Date());
  const map: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  return map[label] ?? 0;
};

/** Monday (YYYY-MM-DD) of the current Kigali week. */
export const startOfKigaliWeek = (): string => {
  const wd = kigaliWeekday();
  const daysFromMonday = wd === 0 ? 6 : wd - 1;
  return kigaliDayOffset(daysFromMonday);
};

/** Stable id for the current Mon–Sun Kigali week (Monday date). */
export const kigaliWeekId = (): string => startOfKigaliWeek();


export const relativeDateHints = (): string => {
  const today = kigaliDayOffset(0);
  const yesterday = kigaliDayOffset(1);
  const twoDaysAgo = kigaliDayOffset(2);
  const threeDaysAgo = kigaliDayOffset(3);
  const weekAgo = kigaliDayOffset(7);
  const twoWeeksAgo = kigaliDayOffset(14);
  return [
    `today=${today}`,
    `yesterday=${yesterday}`,
    `two days ago≈${twoDaysAgo}`,
    `a few days ago≈${threeDaysAgo}`,
    `last week≈${weekAgo} (use a day within that week if they are vague; prefer ${weekAgo})`,
    `two weeks ago≈${twoWeeksAgo}`,
  ].join("; ");
};

const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const pad2 = (n: number): string => String(n).padStart(2, "0");

const toIso = (year: number, month: number, day: number): string | null => {
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return `${year}-${pad2(month)}-${pad2(day)}`;
};

/**
 * Pull the purchase date from vision/receipt text (not the day the photo was sent).
 * Prefers an explicit RECEIPT_DATE line, then ISO / DMY / "23 Aug 2026" forms.
 */
export const extractReceiptDate = (text: string): string | null => {
  const raw = text.trim();
  if (!raw) return null;

  const labeled = raw.match(/\bRECEIPT_DATE\s*:\s*(\d{4}-\d{2}-\d{2})\b/i);
  if (labeled) return labeled[1];

  const iso = raw.match(/\bon\s+(\d{4}-\d{2}-\d{2})\b/i) ?? raw.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (iso) {
    const candidate = toIso(
      Number(iso[1].slice(0, 4)),
      Number(iso[1].slice(5, 7)),
      Number(iso[1].slice(8, 10)),
    );
    if (candidate) return candidate;
  }

  // Rwanda / EU style: 23/08/2026 or 23-08-26
  const dmy = raw.match(/\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})\b/);
  if (dmy) {
    let year = Number(dmy[3]);
    if (year < 100) year += 2000;
    const candidate = toIso(year, Number(dmy[2]), Number(dmy[1]));
    if (candidate) return candidate;
  }

  const named = raw.match(
    /\b(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})\b|\b([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})\b/,
  );
  if (named) {
    if (named[1] && named[2] && named[3]) {
      const month = MONTHS[named[2].toLowerCase()];
      if (month) {
        const candidate = toIso(Number(named[3]), month, Number(named[1]));
        if (candidate) return candidate;
      }
    }
    if (named[4] && named[5] && named[6]) {
      const month = MONTHS[named[4].toLowerCase()];
      if (month) {
        const candidate = toIso(Number(named[6]), month, Number(named[5]));
        if (candidate) return candidate;
      }
    }
  }

  return null;
};

/** Caption/voice override like "yesterday" / "last week" — don't force receipt date over it. */
export const captionOverridesDate = (caption: string): boolean => {
  const t = caption.trim().toLowerCase();
  if (!t) return false;
  return (
    /\b(yesterday|today|last week|two days ago|a few days ago|two weeks ago)\b/.test(t) ||
    /\bon\s+\d{4}-\d{2}-\d{2}\b/.test(t) ||
    /\b\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}\b/.test(t)
  );
};

/** Exact calendar windows for spending queries, distinct from a vague purchase date. */
export const queryDateHints = (): string => {
  const day = formatDay(new Date());
  const date = new Date(`${day}T12:00:00Z`);
  const year = date.getUTCFullYear(), month = date.getUTCMonth();
  const iso = (value: Date): string => value.toISOString().slice(0, 10);
  const monthDay = (offset: number, d: number): string => iso(new Date(Date.UTC(year, month + offset, d, 12)));
  const monday = new Date(`${startOfKigaliWeek()}T12:00:00Z`);
  const shift = (n: number): string => iso(new Date(monday.getTime() + n * 86400000));
  return JSON.stringify({
    today: day, recently: [kigaliDayOffset(29), day],
    thisWeek: [shift(0), shift(6)], lastWeek: [shift(-7), shift(-1)],
    thisMonth: [monthDay(0, 1), monthDay(1, 0)], lastMonth: [monthDay(-1, 1), monthDay(0, 0)],
    thisYear: [`${year}-01-01`, `${year}-12-31`],
  });
};

export function monthQuery(month: string): ExpenseQuery | null {
  if (!/^20[0-9]{2}-(0[1-9]|1[0-2])$/.test(month)) return null;
  const from = `${month}-01`;
  const end = new Date(`${from}T12:00:00Z`);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  return { from, to: end.toISOString().slice(0, 10), category: "", person: "", search: "", currency: "RWF", view: "categories" };
}
