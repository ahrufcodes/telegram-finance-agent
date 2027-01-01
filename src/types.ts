import type { ReceiptDetails, ReceiptResolution } from "./receipt-currency";
import type { FinanceRequest } from "./finance";
import type { Currency } from "./currency";
export type { Currency } from "./currency";

export const SHEET_TAB = "Expenses";
export const SUMMARY_TAB = "Summary";
export const HEADERS = [
  "Logged", "Date", "What", "Tags", "Paid in", "Amount", "RWF", "NGN", "USD",
  "RWF per USD", "NGN per USD", "Rate source", "Rate date", "Original message", "Paid currency per USD",
  "Payment method", "Trip", "Receipt ID", "Entry ID", "Split count", "Full bill", "Fronted for",
] as const;

export const PAYMENT_METHODS = ["cash", "card", "momo", "transfer"] as const;
export type PaymentMethod = typeof PAYMENT_METHODS[number];
export function parsePaymentMethod(value: unknown): PaymentMethod | undefined {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  return PAYMENT_METHODS.find(method => method === normalized);
}

export type Trip = { name: string; currency: Currency; from: string; to: string };
export type DailyBudget = { amount: number; currency: Currency; alerted?: { day: string; level: number } };
export type Preferences = { trips: Trip[]; budget?: DailyBudget; banter?: boolean };
export type SettingAction =
  | { action: "set_banter"; enabled: boolean }
  | { action: "start_trip"; trip: Trip }
  | { action: "set_budget"; budget: DailyBudget }
  | { action: "show_trip" | "end_trip" | "show_budget" | "clear_budget" };
export type ExpenseDetails = {
  paymentMethod?: PaymentMethod;
  trip?: string;
  receiptId?: string;
  entryId?: string;
  split?: { count: number; total: number; frontedFor?: string };
};

export type ParseIntent = "briefing" | "finance" | "settings" | "log" | "edit" | "query" | "ask" | "chat" | "cancel" | "undo";
export type EditPatch = {
  paymentMethod?: PaymentMethod | null;
  trip?: string | null;
  amount: number | null;
  currency: Currency | null;
  description: string | null;
  tags: string[] | null;
  expense_date: string | null;
};
export type ParsedItem = {
  free?: boolean;
  split?: ExpenseDetails["split"];
  paymentMethod?: PaymentMethod;
  trip?: string;
  description: string;
  amount: number;
  currency: Currency | null;
  tags: string[];
  expense_date: string | null;
  recipient?: string;
  source_line?: string;
};
export type LearnedPerson = { name: string; tags: string[] };
export type ExpenseQuery = {
  entryIds?: string[];
  from: string;
  to: string;
  category: string;
  alsoMatch?: string[];
  person: string;
  search: string;
  currency: Currency;
  view: "total" | "list" | "lookup" | "breakdown" | "categories" | "currencies" | "methods" | "insights" | "chart";
  paidIn?: Currency;
  paymentMethod?: PaymentMethod;
  trip?: string;
  compareFrom?: string;
  compareTo?: string;
};
export type ParseResult = {
  intent: ParseIntent;
  settings?: SettingAction;
  finance?: FinanceRequest;
  continuesReceipt?: boolean;
  reviewReceipt?: boolean;
  previewOnly?: boolean;
  incompleteLines?: boolean;
  unverifiedBreakdown?: boolean;
  receiptResolution?: ReceiptResolution;
  awaitingCurrencyOnly?: boolean;
  awaitingPaidTotal?: boolean;
  totalMismatch?: { printed: number; parsed: number };
  items: ParsedItem[];
  edit: EditPatch | null;
  ask: string | null;
  people: LearnedPerson[];
  targetRow?: number;
  query?: ExpenseQuery;
  reply?: string;
  banter?: string;
  clarificationFor?: "log" | "edit" | "query" | "chat";
};
export type FxRates = {
  rates?: Partial<Record<Currency, number>>;
  rwfPerUsd: number;
  ngnPerUsd: number;
  fxDate: string;
  source: string;
};
export type ConvertedRow = ExpenseDetails & {
  description: string;
  tags: string[];
  currencyOriginal: Currency;
  amountOriginal: number;
  amountRwf: number;
  amountNgn: number;
  amountUsd: number;
  expenseDate: string;
  rawText: string;
  fx: FxRates;
};
export type PendingSession = {
  kind?: "log" | "edit" | "query" | "chat";
  priorText: string;
  receiptId?: string;
  receiptFileId?: string;
  retryRead?: boolean;
  secondPhoto?: {fileId: string; hash: string};
  receiptMessageId?: number;
  saveAgain?: boolean;
  approval?: string;
  receiptDetails?: ReceiptDetails;
  question: string;
  draft: ParseResult;
  expiresAt: number;
};
export type Conversation = {
  history: Array<{ role: "user" | "assistant"; content: string }>;
  pending?: PendingSession;
  lastQuery?: ExpenseQuery;
  recentBanter?: string[];
  reportLinks?: { id: string; query: ExpenseQuery; expires: number; compareFrom?: string; compareTo?: string }[];
  lastResult?: { kind: "query" | "log" | "edit" | "undo"; summary: string };
  lastSavedRows?: number[];
  editEntry?: { id: string; expiresAt: number };
  lastListedRows?: number[];
  updatedAt: number;
};
