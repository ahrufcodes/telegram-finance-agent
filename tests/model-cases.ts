// Only fictional, fixed examples. Exercise the production prompts and validators.
// No Telegram, Google, storage, or real conversation history is passed in.
import { withCalendar } from "../src/calendar";
import { parseExpenseText, type ParseContext } from "../src/parse";
import { receiptDetails } from "../src/receipt-currency";
import { localDayOffset, startOfLocalWeek } from "../src/dates";
import { routePhotoReply } from "../src/photo-replies";
import type { Conversation, ParseResult } from "../src/types";
import { row } from "./fixtures";

type Check = (result: ParseResult) => boolean;
function scenarios() {
  const day = localDayOffset(0);
  const trip = { name: "Saudi Arabia", from: localDayOffset(7), to: localDayOffset(-7), currency: "SAR" as const };
  const context = {
    trips: [trip],
    savedTrips: [trip.name],
    availableTags: ["transport", "food", "cinema", "drinks"],
  };
  const log =
    (amount: number, currency = "SAR"): Check =>
    (r) =>
      r.intent === "log" &&
      r.items.length > 0 &&
      r.items.every((i) => i.currency === currency) &&
      r.items.reduce((n, i) => n + i.amount, 0) === amount;
  const conversation: Conversation = {
    history: [
      { role: "user", content: "coffee 16" },
      { role: "assistant", content: "Saved Coffee — 16.00 SAR." },
    ],
    lastSavedRows: [8],
    lastResult: { kind: "log", summary: "Saved Coffee — 16.00 SAR." },
    updatedAt: Date.now(),
  };
  const last = {
    conversation,
    recentRows: [
      row({
        rowNumber: 8,
        description: "Coffee",
        expenseDate: day,
        currencyOriginal: "SAR",
        amountOriginal: 16,
        trip: trip.name,
        tags: ["drinks"],
      }),
    ],
  };
  const old = row({
    entryId: "fictional-old",
    rowNumber: 3,
    description: "Bagel",
    expenseDate: day,
    amountOriginal: 11,
    currencyOriginal: "SAR",
    tags: ["food"],
  });
  const replied = { ...last, recentRows: [old, ...last.recentRows], repliedRows: [old] };
  const noWrite: Check = (r) => ["ask", "query", "chat", "briefing"].includes(r.intent);
  const receipt =
    "Receipt extraction (may contain errors):\nMERCHANT_NAME: Sample Market\nMERCHANT_LOCATION: الدمام، المملكة العربية السعودية\nRECEIPT_CURRENCY: NOT_PRINTED\nPAID_TOTAL: 23\nItem: Fruit 20 VAT 3 net paid 23\nUser caption: (none)";
  const cases: Record<string, [string, Check, ParseContext?]> = {
    repliedChange: [
      "was 13 actually",
      (r) => r.intent === "edit" && r.targetRow === 3 && r.edit?.amount === 13,
      replied,
    ],
    repliedQuestion: [
      "how much was this?",
      (r) => r.intent === "query" && r.query?.entryIds?.[0] === old.entryId,
      replied,
    ],
    caption: [
      receipt.replace("(none)", "how much is this?"),
      (r) => log(23)(r) && !!r.previewOnly,
      { receipt: true, receiptDetails: receiptDetails(receipt, "how much is this?") },
    ],
    free: [
      "Receipt extraction (may contain errors):\nRECEIPT_CURRENCY: SAR\nPAID_TOTAL: 18\nItem: Pencils 18\nItem: Pencils 0 FREE\nUser caption: (none)",
      (r) => log(18)(r) && r.items.length === 2 && r.items.some((i) => i.free),
      { receipt: true },
    ],
    travel: ["cab 27 then tea 4.5", log(31.5)],
    arabic: ["دفعت ١٢٫٥٠ ريال على القهوة", log(12.5)],
    noTripRiyals: ["coffee 12 riyals", (r) => r.intent === "ask", { trips: [], savedTrips: [] }],
    explicitOtherRiyal: ["coffee 12 Qatari riyals", log(12, "QAR")],
    quantity: ["two scarves for 37 riyals each, 3 hats 10 each too", log(104)],
    override: ["wifi 9 usd", log(9, "USD")],
    dates: [
      "taxi 8 yesterday, juice 3 today",
      (r) =>
        log(11)(r) &&
        r.items.length === 2 &&
        r.items.some((i) => i.amount === 8 && i.expense_date === localDayOffset(1)) &&
        r.items.some((i) => i.amount === 3 && i.expense_date === day),
    ],
    split: ["dinner was 120 SAR split between 3 of us", log(40)],
    correction: [
      "actually that was 18 not 16",
      (r) => r.intent === "edit" && r.targetRow === 8 && r.edit?.amount === 18,
      last,
    ],
    duplicateQuestion: [
      "wait did that coffee save or do i need to send it again",
      (r) => r.intent === "query" && r.query?.view === "lookup",
      last,
    ],
    hypothetical: ["if I grab another coffee for 16 how much will that leave?", noWrite, last],
    declined: ["payment failed for the 65 SAR taxi, didn't go through", noWrite],
    query: [
      "have i logged any movies lately",
      (r) =>
        r.intent === "query" &&
        r.query?.view === "lookup" &&
        [r.query.category, ...(r.query.alsoMatch ?? [])].includes("cinema") &&
        r.query.from === localDayOffset(29),
    ],
    today: [
      "how much have i spent today?",
      (r) => r.intent === "query" && r.query?.currency === "SAR" && r.query.from === day && !r.query.paidIn,
    ],
    paidFilter: [
      "show me only things actually paid for in dollars this month",
      (r) =>
        r.intent === "query" &&
        r.query?.paidIn === "USD" &&
        r.query.view === "list" &&
        r.query.from === day.slice(0, 7) + "-01",
    ],
    weekly: [
      "how much have i spent this week?",
      (r) => r.intent === "query" && r.query?.from === startOfLocalWeek() && r.query.currency === "SAR",
    ],
    followup: [
      "and yesterday in dollars?",
      (r) =>
        r.intent === "query" &&
        r.query?.currency === "USD" &&
        r.query.from === localDayOffset(1) &&
        r.query.to === localDayOffset(1) &&
        r.query.category === "food" &&
        !r.query.paidIn,
      {
        conversation: {
          updatedAt: Date.now(),
          history: [
            { role: "user", content: "how much on food today?" },
            { role: "assistant", content: "You logged 30 SAR on food today." },
          ],
          lastQuery: {
            from: day,
            to: day,
            category: "food",
            person: "",
            search: "",
            currency: "SAR",
            view: "total",
          },
        },
      },
    ],
    merchant: [receipt, log(23), { receipt: true, receiptDetails: receiptDetails(receipt) }],
    missingArrival: [
      "what have i spent since i got here",
      (r) => r.intent === "ask",
      { trips: [], savedTrips: [] },
    ],
    unpaid: ["they quoted me 150 SAR for a ride but I walked", noWrite],
    discount: ["Jacket was 100 but got 20 off, paid 80 SAR", log(80)],
    tripTotal: [
      "what have i spent since i got here",
      (r) =>
        r.intent === "query" &&
        r.query?.currency === "SAR" &&
        (r.query.trip === trip.name || r.query.from === trip.from) &&
        !r.query.paidIn,
    ],
    mixed: [
      "hotel 245 SAR, data SIM $7, juice 9 SAR",
      (r) =>
        r.intent === "log" &&
        r.items.length === 3 &&
        r.items.some((i) => i.currency === "USD" && i.amount === 7) &&
        r.items.filter((i) => i.currency === "SAR").length === 2,
    ],
    singleAck: [
      "nice thanks!",
      (r) => r.intent === "chat" && !r.continuesReceipt,
      {
        conversation: {
          history: [
            { role: "user", content: "Sent a receipt photo" },
            { role: "assistant", content: "Which currency was this in?" },
          ],
          updatedAt: Date.now(),
          pending: {
            priorText: "Coffee 12",
            question: "Which currency was this in?",
            receiptId: "test",
            draft: {
              intent: "ask",
              items: [],
              edit: null,
              people: [],
              ask: "Which currency was this in?",
              awaitingCurrencyOnly: true,
            },
            expiresAt: Date.now() + 60_000,
          },
        },
      },
    ],
    noRepeat: ["perfect thanks", (r) => r.intent === "chat", last],
    ambiguous: ["sent my cousin 50", (r) => r.intent === "ask"],
  };
  return { cases, context };
}
export const scenarioNames = [...Object.keys(scenarios().cases), "ack", "switch", "both"];
export async function evaluateScenario(key: string, name: string) {
  const { cases, context } = scenarios();
  const scenario = cases[name];
  if (scenario) {
    const [input, check, extra] = scenario;
    const r = await withCalendar(extra?.trips ?? context.trips, () =>
      parseExpenseText(key, input, {}, { ...context, ...extra }),
    );
    return {
      pass: check(r),
      intent: r.intent,
      amounts: r.items.map((i) => [i.amount, i.currency, i.expense_date]),
      query: r.query,
      ask: r.ask,
    };
  }
  const input =
    name === "ack"
      ? "BRILLIANT"
      : name === "switch"
        ? "hang on tell me what i spent on lunch"
        : "use Saudi riyals for both purchases";
  const answers = await routePhotoReply(
    { OPENAI_API_KEY: key } as Env,
    { text: input, chat: { id: 1 }, message_id: 8 },
    ["Market", "Station"].map((label, i) => ({
      label,
      number: i + 1,
      messageId: i + 1,
      pending: {
        question: "Which currency were you charged in?",
        priorText: "",
        expiresAt: Date.now() + 60000,
        draft: { intent: "ask", awaitingCurrencyOnly: true, ask: "Currency?", items: [], edit: null, people: [] },
      },
    })),
  );
  return { pass: name === "both" ? answers?.length === 2 : answers === undefined, routed: answers?.length };
}
