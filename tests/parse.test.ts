import { afterEach, describe, expect, it, vi } from "vitest";
import { isChitchat, hasExplicitCurrency } from "../src/chitchat";
import { normalizeDecision, parseExpenseText, PARSE_SCHEMA, matchesParseSchema } from "../src/parse";
import { getConversation, saveTurn } from "../src/session";
import { item, decision, row, MemoryStorage } from "./fixtures";

afterEach(() => vi.unstubAllGlobals());
const context = { recentRows: [row()] };
const model = (reply: unknown) => {
  const fetch = vi.fn(async (_url: RequestInfo | URL, _options?: RequestInit) => Response.json({ message: { content: [{ text: JSON.stringify(reply) }] } }));
  vi.stubGlobal("fetch", fetch); return fetch;
};

describe("language interpretation", () => {
  it.each([
    "Have I spent 5000 RWF at Simba?", "I haven't spent 5000 RWF at Simba",
    "Don't log this: spent 5000 RWF at Simba", "If I spend 5000 RWF at Simba, how much will remain?",
  ])("never writes a question/negation/hypothetical: %s", text => {
    expect(normalizeDecision(decision(), text).intent).toBe("ask");
  });
  it("always sends natural text through intent interpretation, including receipt-shaped sentences", async () => {
    const fetch = model(decision({ intent: "query", items: [] }));
    const result = await parseExpenseText("fake", "Have I spent 5000 RWF at Simba?");
    expect(fetch).toHaveBeenCalledOnce(); expect(result.intent).toBe("query");
  });
  it.each([
    ["last one was not 7000, it was 2000", { amount: 2000 }, "amount", 2000],
    ["it's RWF not naira", { currency: "RWF" }, "currency", "RWF"],
    ["change last description to 2 eggs", { description: "2 eggs" }, "description", "2 eggs"],
  ])("preserves semantic corrections: %s", (input, patch, field, expected) => {
    const result = normalizeDecision(decision({ intent: "edit", target_row: 2,
      edit: { ...decision().edit, ...patch } }), input as string, context);
    expect(result.intent).toBe("edit"); expect(result.edit?.[field as keyof NonNullable<typeof result.edit>]).toBe(expected);
    if (field === "description") expect(result.edit?.amount).toBeNull();
  });
  it("does not treat actually as an instruction to edit", () => {
    expect(normalizeDecision(decision(), "actually I bought bread for 2000 RWF", context).intent).toBe("log");
  });
  it("does not invent people from spoken number words", () => {
    expect(normalizeDecision(decision({ items: [item("lunch", 20, "USD")] }), "I paid twenty dollars for lunch").intent).toBe("log");
  });
  it("keeps item categories and recipients separate", () => {
    const result = normalizeDecision(decision({ items: [item(), item("transport", 500)] }), "bread 2000 and transport 500");
    expect(result.items[0]?.tags).not.toContain("transport");
    expect(result.items[1]?.tags).not.toContain("food");
  });
  it("does not turn ordinary local payments into missing-currency questions", () => {
    expect(normalizeDecision(decision({ items: [item("lunch", 2000)] }), "I paid 2000 for lunch").intent).toBe("log");
  });
  it("preserves yesterday and multiple receipt items from the semantic parser", async () => {
    model(decision({ items: [{ ...item("soap"), tags: ["household"], expense_date: "2026-09-30" }, item("transport", 500)] }));
    const result = await parseExpenseText("fake", "bought soap 2000 RWF at Simba yesterday\nand transport 500");
    expect(result.items).toHaveLength(2); expect(result.items[0]?.expense_date).toBe("2026-09-30");
    expect(result.items[0]?.tags).not.toContain("food");
  });
  it("rejects missing amounts, unsupported currency, and invalid dates", () => {
    for (const patch of [{amount:0}, {currency:"ZZZ"}, {expense_date:"2026-02-30"}]) {
      expect(normalizeDecision(decision({ items: [{ ...item(), ...patch }] }), "an expense").intent).toBe("ask");
    }
  });
  it("does not invent edit targets", () => {
    expect(normalizeDecision(decision({ intent:"edit", target_row:999, edit:{...decision().edit,amount:5} }), "change taxi to 5", context).intent).toBe("ask");
  });
  it("keeps ambiguous or low-confidence messages away from the ledger", () => {
    expect(normalizeDecision(decision({ confidence:"low" }), "maybe this one?").intent).toBe("ask");
  });
  it("passes both sides of the conversation and the pending question to the model", async () => {
    const storage = new MemoryStorage();
    const conversation = await getConversation(storage,"1");
    await saveTurn(storage,"1",conversation,"I bought bread","How much was the bread?");
    const fetch = model(decision());
    await parseExpenseText("fake","I paid 2000 RWF for it",{}, {conversation});
    const payload = JSON.parse(fetch.mock.calls[0]![1]!.body as string);
    expect(payload.messages.slice(1)).toEqual([
      {role:"user",content:"I bought bread"}, {role:"assistant",content:"How much was the bread?"},
      {role:"user",content:"I paid 2000 RWF for it"},
    ]);
  });
  it("recognizes only whole-message acknowledgement and currency symbols", () => {
    expect(isChitchat("bread 2000\nthanks")).toBe(false);
    expect(isChitchat("thanks")).toBe(true);
    expect(hasExplicitCurrency("sent $20 to mum")).toBe(true);
    expect(hasExplicitCurrency("sent ₦20000 to mum")).toBe(true);
  });
});

it("does not override a semantic category because of a keyword inside a product name",()=>{
  const result=normalizeDecision(decision({items:[{...item("coffee table",50000),tags:["furniture","shopping"]}]}),"coffee table 50000");
  expect(result.items[0]?.tags).not.toContain("food");
});

describe("Cohere generation failures", () => {
  const generationFailure = () => Response.json(
    { message: "No valid response generated. Try updating messages" }, { status: 422 },
  );
  it("recovers the AI spending query after a transient structured-output failure", async () => {
    const query = { ...decision().query, from: "2026-10-01", to: "2026-10-31", category: "ai" };
    const fetch = vi.fn()
      .mockResolvedValueOnce(generationFailure())
      .mockResolvedValueOnce(Response.json({ message: { content: [{
        text: JSON.stringify(decision({ intent: "query", items: [], query })),
      }] } }));
    vi.stubGlobal("fetch", fetch);
    const result = await parseExpenseText("fake", "how much did i spend on AI this month?");
    expect(result.intent).toBe("query");
    expect(result.query).toEqual(query);
    expect(fetch).toHaveBeenCalledTimes(2);
    const first = fetch.mock.calls[0]![1] as RequestInit;
    const second = fetch.mock.calls[1]![1] as RequestInit;
    expect(second.body).toBe(first.body);
    expect(second.signal).toBe(first.signal);
  });
  it.each([
    [422, { message: "Invalid response_format schema" }],
    [401, { message: "Invalid API token" }],
    [429, { message: "Rate limit exceeded" }],
    [422, null],
  ])("does not retry permanent or unrelated errors (%s)", async (status, body) => {
    const fetch = vi.fn(async () => Response.json(body, { status }));
    vi.stubGlobal("fetch", fetch);
    await expect(parseExpenseText("fake", "how much did i spend on AI this month?"))
      .rejects.toThrow(`Expense interpretation failed (${status})`);
    expect(fetch).toHaveBeenCalledOnce();
  });
  it("stops after three unsuccessful generations and retains a useful diagnostic", async () => {
    const fetch = vi.fn(async () => generationFailure());
    vi.stubGlobal("fetch", fetch);
    await expect(parseExpenseText("fake", "how much did i spend on AI this month?"))
      .rejects.toThrow("Expense interpretation failed (422): No valid response generated");
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it("uses schema-validated JSON mode if constrained generation keeps failing", async () => {
    const result = decision({intent:"query",items:[],query:{...decision().query,view:"breakdown",compare_from:"",compare_to:"",trip:"",paid_in:"",payment_method:""}});
    expect(matchesParseSchema(result)).toBe(true);
    const fetch = vi.fn().mockResolvedValueOnce(generationFailure()).mockResolvedValueOnce(generationFailure())
      .mockResolvedValueOnce(Response.json({message:{content:[{text:JSON.stringify(result)}]}}));
    vi.stubGlobal("fetch",fetch);
    expect((await parseExpenseText("fake","break that down")).query?.view).toBe("breakdown");
    const final = JSON.parse(fetch.mock.calls[2]![1].body);
    expect(final.response_format).toEqual({type:"json_object"});
    expect(final.messages[0].content).toContain(JSON.stringify(PARSE_SCHEMA));
  });
  it("rejects incomplete JSON-mode decisions before they can reach the ledger", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(generationFailure()).mockResolvedValueOnce(generationFailure())
      .mockResolvedValueOnce(Response.json({message:{content:[{text:JSON.stringify({intent:"log",confidence:"high"})}]}}));
    vi.stubGlobal("fetch",fetch);
    await expect(parseExpenseText("fake","bread 2000")).rejects.toThrow("invalid decision");
  });
});

it.each(["thanks","hey","I..."])("does not turn a social message into a write: %s",text=>{
  expect(normalizeDecision(decision(),text).intent).toBe("ask");
});

it("keeps an active comparison during a refinement and clears it only when requested",()=>{
  const previous={from:"2026-09-01",to:"2026-09-30",category:"ai",person:"",search:"",currency:"RWF" as const,
    view:"total" as const,compareFrom:"2026-08-01",compareTo:"2026-08-31"};
  const context={conversation:{history:[],updatedAt:Date.now(),lastQuery:previous}};
  const data=decision({intent:"query",query_context:"followup",query:{...decision().query,from:previous.from,to:previous.to,search:"ChatGPT"}});
  expect(normalizeDecision(data,"actually just ChatGPT",context).query?.compareFrom).toBe("2026-08-01");
  expect(normalizeDecision({...data,query_context:"stop_comparing"},"just September, no comparison",context).query?.compareFrom).toBeUndefined();
  expect(normalizeDecision({...data,query_context:"new"},"what about my food total?",context).query?.compareFrom).toBeUndefined();
});

it("inherits the other period when a follow-up reverses the previous comparison", () => {
  const previous = { from: "2026-08-01", to: "2026-08-31", category: "ai", person: "", search: "",
    currency: "RWF" as const, view: "total" as const, compareFrom: "2026-09-01", compareTo: "2026-09-30" };
  const context = { conversation: { history: [], updatedAt: Date.now(), lastQuery: previous } };
  const query = { ...decision().query, from: previous.compareFrom, to: previous.compareTo, search: "ChatGPT" };
  const result = normalizeDecision(decision({ intent: "query", query_context: "followup", query }), "actually just ChatGPT", context);
  expect(result.query).toMatchObject({ from: "2026-09-01", to: "2026-09-30", compareFrom: "2026-08-01", compareTo: "2026-08-31" });
});

it("asks for distinct periods instead of claiming an identical-period comparison", () => {
  const query = { ...decision().query, from: "2026-09-01", to: "2026-09-30", compare_from: "2026-09-01", compare_to: "2026-09-30" };
  const result = normalizeDecision(decision({ intent: "query", query }), "compare those months");
  expect(result).toMatchObject({ intent: "ask", clarificationFor: "query" });
});
