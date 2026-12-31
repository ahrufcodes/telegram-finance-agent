import { modelReply } from "./openai-fixtures";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/sheets",()=>({
  appendExpenseRows:vi.fn(async()=>[3]),updateExpenseRow:vi.fn(async()=>{}),
  deleteLastExpenseRow:vi.fn(async()=>({description:"dinner",amount:"6000",currency:"RWF"})),
  listExpenseRows:vi.fn(async()=>[]),sumToday:vi.fn(async()=>({count:0,rwf:0,ngn:0,usd:0})),
}));
vi.mock("../src/telegram",()=>({
  sendChatAction:vi.fn(async()=>{}),sendMessage:vi.fn(async()=>true),sendStatus:vi.fn(async()=>{}),getMessageImageFileId:vi.fn(()=>null),downloadTelegramFile:vi.fn(),
}));
vi.mock("../src/people",async(importOriginal)=>{
  const original=await importOriginal<typeof import("../src/people")>();
  return {...original,loadPeopleMap:vi.fn(async()=>({}))};
});
vi.mock("../src/fx",async(importOriginal)=>{
  const original=await importOriginal<typeof import("../src/fx")>();
  return {...original,getDailyFx:vi.fn(async()=>({rates:{SAR:3.75},rwfPerUsd:1500,ngnPerUsd:1600,fxDate:"2026-10-01",source:"test"}))};
});
import { handleMessage } from "../src/bot";
import { appendExpenseRows, updateExpenseRow, listExpenseRows, deleteLastExpenseRow } from "../src/sheets";
import { sendMessage, sendStatus } from "../src/telegram";
import { getConversation } from "../src/session";
import { decision, item, row, MemoryStorage } from "./fixtures";
const env={TELEGRAM_BOT_TOKEN:"fake",OPENAI_API_KEY:"fake",KNOWN_PEOPLE_JSON:"{}"} as Env;
let storage:MemoryStorage;
let requests:Array<{input:Array<{role:string;content:string}>}>;
let modelReplies:unknown[];
async function send(text:string,reply:unknown=decision()){
  modelReplies.push(reply);
  await handleMessage(env,{message_id:1,chat:{id:1},from:{id:1},text},storage);
}
beforeEach(()=>{
  vi.clearAllMocks();storage=new MemoryStorage();requests=[];modelReplies=[];
  vi.mocked(listExpenseRows).mockResolvedValue([row()]);
  vi.stubGlobal("fetch",vi.fn(async(_url,opts)=>{
    const req = JSON.parse(opts.body); requests.push(req); return modelReply(modelReplies.shift(), req.text.format);
  }));
});
afterEach(()=>vi.unstubAllGlobals());
describe("complete conversations",()=>{
  it("answers spending questions without appending, editing, or deleting",async()=>{
    await send("How much did I spend on food?",decision({intent:"query",items:[],query:{...decision().query,category:"food"}}));
    expect(sendMessage).toHaveBeenLastCalledWith("fake",1,expect.stringContaining("6,000 RWF"),{throwOnError:true});
    expect(appendExpenseRows).not.toHaveBeenCalled();expect(updateExpenseRow).not.toHaveBeenCalled();expect(deleteLastExpenseRow).not.toHaveBeenCalled();
  });
  it("currency clarification completes the pending transfer without touching dinner",async()=>{
    await send("sent mum 20k",decision({intent:"ask",items:[{...item("sent to mum",20000,""),recipient:"mum"}],reply:"Was that RWF, naira, or dollars?"}));
    await send("sorry naira",decision({items:[{...item("sent to mum",20000,"NGN"),recipient:"mum"}]}));
    expect(appendExpenseRows).toHaveBeenCalledWith(env,[expect.objectContaining({amountOriginal:20000,currencyOriginal:"NGN"})]);
    expect(updateExpenseRow).not.toHaveBeenCalled();
    expect(requests[1]!.input.some(m=>m.content==="Was that RWF, naira, or dollars?")).toBe(true);
  });
  it("protects an unrelated saved row if the model mistakes a draft clarification for an edit",async()=>{
    await send("sent mum 20k",decision({intent:"ask",reply:"Which currency?"}));
    await send("sorry naira",decision({intent:"edit",target_row:2,edit:{...decision().edit,currency:"NGN"}}));
    expect(updateExpenseRow).not.toHaveBeenCalled();
  });
  it("keeps context for sentence replies and same again after a successful log",async()=>{
    await send("I bought bread",decision({intent:"ask",items:[item("bread",0)],reply:"How much was the bread?"}));
    await send("I paid 2000 RWF for it");
    await send("same again");
    expect(appendExpenseRows).toHaveBeenCalledTimes(2);
    expect(requests[1]!.input.some(m=>m.content==="I bought bread")).toBe(true);
    expect(requests[2]!.input.some(m=>m.role==="assistant"&&m.content.startsWith("Saved bread"))).toBe(true);
  });
  it("updates a description containing numbers without changing the amount",async()=>{
    await send("change last description to 2 eggs",decision({intent:"edit",target_row:2,edit:{...decision().edit,description:"2 eggs"}}));
    expect(updateExpenseRow).toHaveBeenCalledWith(env,2,expect.objectContaining({description:"2 eggs",amountOriginal:6000}),"dinner 6000");
  });
  it("does not silently overwrite dollar or naira currency symbols with earlier currency",async()=>{
    await send("sent $20 to mum",decision({items:[{...item("sent to mum",20,"USD"),recipient:"mum"}]}));
    expect(appendExpenseRows).toHaveBeenCalledWith(env,[expect.objectContaining({currencyOriginal:"USD",amountOriginal:20})]);
  });
  it("keeps a real expense ending in thanks",async()=>{
    await send("bread 2000\nthanks");expect(appendExpenseRows).toHaveBeenCalledOnce();
  });
  it("cancels only unfinished work and retains no live draft",async()=>{
    await send("bread",decision({intent:"ask",reply:"How much?"}));
    await send("/cancel");
    expect((await getConversation(storage,"1:1")).pending).toBeUndefined();expect(deleteLastExpenseRow).not.toHaveBeenCalled();
  });
  it("supports query follow-ups with saved filters and both sides of the dialogue",async()=>{
    await send("food this month?",decision({intent:"query",query:{...decision().query,from:"2026-10-01",to:"2026-10-31",category:"food"}}));
    await send("and last month?",decision({intent:"query",query:{...decision().query,from:"2026-09-01",to:"2026-09-30",category:"food"}}));
    expect(requests[1]!.input[0]!.content).toContain('"category":"food"');
    expect(sendMessage).toHaveBeenLastCalledWith("fake",1,expect.stringContaining("in September 2026"),{throwOnError:true});
    expect(appendExpenseRows).not.toHaveBeenCalled();
  });
});

it("remembers explicit people hints in durable storage for later messages",async()=>{
  await send("Alex is my brother",decision({intent:"chat",items:[],people:[{name:"Alex",tags:["brother","family"]}],reply:"Remembered Alex as your brother."}));
  await send("bread 2000");
  expect(requests[1]!.input[0]!.content).toContain("alex: brother, family, alex");
  expect(await storage.get("people:1")).toEqual({alex:["brother","family","alex"]});
});

it("lets acknowledgements and reactions use the conversation without nagging about a draft",async()=>{
  await send("bought bread",decision({intent:"ask",items:[item("bread",0)],reply:"How much was it?"}));
  await send("thanks",decision({intent:"chat",items:[],reply:"You're welcome!"}));
  expect(sendMessage).toHaveBeenLastCalledWith("fake",1,"You're welcome!",{throwOnError:true});
  expect((await getConversation(storage,"1:1")).pending?.question).toBe("How much was it?");
  expect(requests[1]!.input.some(message=>message.content==="How much was it?")).toBe(true);
  expect(sendStatus).not.toHaveBeenCalled();
  expect(appendExpenseRows).not.toHaveBeenCalled();
});

it("retains verified answers and displayed row order for reactions and 'the first one'",async()=>{
  vi.mocked(listExpenseRows).mockResolvedValue([row({rowNumber:2}),row({rowNumber:3})]);
  await send("show my food spending",decision({intent:"query",query:{...decision().query,category:"food",view:"list"}}));
  expect((await getConversation(storage,"1:1")).lastListedRows).toEqual([3,2]);
  await send("that's a lot",decision({intent:"chat",items:[],reply:"Want to look at which entries made up most of it?"}));
  expect(requests[1]!.input[0]!.content).toContain("12,000 RWF");
  expect(requests[1]!.input[0]!.content).toContain("[3,2]");
  expect(appendExpenseRows).not.toHaveBeenCalled();expect(updateExpenseRow).not.toHaveBeenCalled();
});

it("keeps a purchase draft through an unrelated lookup and then finishes it",async()=>{
  await send("bought bread",decision({intent:"ask",items:[item("bread",0)],reply:"How much?"}));
  await send("first what did I spend on food?",decision({intent:"query",query:{...decision().query,category:"food"}}));
  expect((await getConversation(storage,"1:1")).pending?.kind).toBe("log");
  await send("the bread was 2000",decision());
  expect(appendExpenseRows).toHaveBeenCalledOnce();
  expect((await getConversation(storage,"1:1")).lastSavedRows).toEqual([3]);
  expect((await getConversation(storage,"1:1")).pending).toBeUndefined();
});

it("clears an answered query clarification without confusing it with an expense draft",async()=>{
  await send("compare my spending",decision({intent:"ask",items:[],clarification_for:"query",reply:"Which periods?"}));
  await send("September and August",decision({intent:"query",query:{...decision().query,from:"2026-09-01",to:"2026-09-30",compare_from:"2026-08-01",compare_to:"2026-08-31"}}));
  const conversation=await getConversation(storage,"1:1");
  expect(conversation.pending).toBeUndefined();
  expect(conversation.lastQuery?.compareFrom).toBe("2026-08-01");
  expect(appendExpenseRows).not.toHaveBeenCalled();
});

it("preserves the original rate on SAR amount corrections", async () => {
  vi.mocked(listExpenseRows).mockResolvedValue([row({
    currencyOriginal: "SAR", amountOriginal: 37.5, originalPerUsd: 3.75,
  })]);
  await send("change the last amount to 75 SAR", decision({
    intent: "edit", target_row: 2, edit: { ...decision().edit, amount: 75, currency: "SAR" },
  }));
  expect(updateExpenseRow).toHaveBeenCalledWith(env, 2, expect.objectContaining({
    amountOriginal: 75, currencyOriginal: "SAR", amountUsd: 20, amountRwf: 30000,
  }), "dinner 6000");
});

it("rejects the entire mixed receipt when a required quote is missing", async () => {
  await send("bread 2000 RWF, coffee 10 AED", decision({ items: [item(), item("coffee", 10, "AED")] }));
  expect(appendExpenseRows).not.toHaveBeenCalled();
  expect(sendMessage).toHaveBeenLastCalledWith("fake", 1, expect.stringContaining("exchange rate for AED"), { throwOnError: true });
});

describe("optional payment details", () => {
  it("saves an ordinary expense once when the model initially asks for a method", async () => {
    modelReplies.push(decision({intent:"ask",reply:"How did you pay for the bread? Cash, card or MoMo?"}));
    await send("bread 2000", decision({items:[item("bread",2000,"DEFAULT")]}));
    expect(requests).toHaveLength(2);
    expect(requests[1]!.input[0]!.content).toContain("Leave payment_method empty");
    expect(appendExpenseRows).toHaveBeenCalledOnce();
    expect(appendExpenseRows).toHaveBeenCalledWith(env,[expect.objectContaining({
      description:"bread",amountOriginal:2000,currencyOriginal:"RWF",paymentMethod:undefined,
    })]);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect((await getConversation(storage,"1:1")).pending).toBeUndefined();
  });

  it("doesn't keep asking or write an uncertain expense if the model insists", async () => {
    const question = decision({intent:"ask", confidence:"low",items:[],reply:"Was that cash or card?"});
    modelReplies.push(question);
    await send("ummm", question);
    expect(requests).toHaveLength(2);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(vi.mocked(sendMessage).mock.calls.at(-1)?.[2]).not.toMatch(/cash|card|how did you pay/i);
    expect((await getConversation(storage,"1:1")).pending).toBeUndefined();
    expect(appendExpenseRows).not.toHaveBeenCalled();
    expect(updateExpenseRow).not.toHaveBeenCalled();
  });

  it("stops an old method question following the user into unrelated chat", async () => {
    const question = "Which payment method did you use?";
    const priorText = "old lunch 3500";
    const now = Date.now();
    await storage.put("conversation:1:1", {
      updatedAt: now,
      history: [{role:"user",content:"hey"},{role:"assistant",content:"Hi!"},
        {role:"user",content:priorText},{role:"assistant",content:question}],
      pending:{priorText,kind:"log",question,draft:{intent:"ask",items:[]},expiresAt:now+60000},
    });
    await send("thanks", decision({intent:"chat",items:[],reply:"You're welcome!"}));
    const messages = requests[0]!.input;
    expect(messages[0]!.content).toContain("Pending draft: null");
    expect(messages.slice(1).map(m=>m.content)).toEqual(["hey","Hi!","thanks"]);
    expect((await getConversation(storage,"1:1")).pending).toBeUndefined();
    expect(appendExpenseRows).not.toHaveBeenCalled();
  });

  it("retains a real missing amount question and respects a supplied method on completion", async () => {
    await send("bought bread",decision({intent:"ask",items:[item("bread",0)],reply:"How much did you pay for bread?"}));
    expect((await getConversation(storage,"1:1")).pending?.question).toBe("How much did you pay for bread?");
    await send("2000 by card",decision({items:[{...item(),payment_method:"card"}]}));
    expect(appendExpenseRows).toHaveBeenCalledWith(env,[expect.objectContaining({paymentMethod:"card"})]);
    expect(requests).toHaveLength(2);
  });
});

describe("optional AI banter", () => {
  const line = "The sourdough starter has a new sponsor.";
  const last = () => vi.mocked(sendMessage).mock.calls.at(-1)?.[2];
  it("uses the same model call, keeps the saved result factual and suppresses repeats", async () => {
    await send("bread 2000", decision({ banter: line }));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({text:{format:{schema:{properties:{banter:{type:"string"}}}}}});
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(last()).toContain("\n\n" + line);
    expect((await getConversation(storage, "1:1")).lastResult?.summary).not.toContain(line);
    expect(JSON.stringify(vi.mocked(appendExpenseRows).mock.calls)).not.toContain(line);
    await send("more bread 2000", decision({ banter: line.toUpperCase() + "!" }));
    expect(last()).not.toContain("\n\n");
    expect(appendExpenseRows).toHaveBeenCalledTimes(2);
  });
  it("lets the model stay silent and discards unsafe asides without losing a purchase", async () => {
    for (const banter of ["", null, {}, "What did you pay with?", "Total 99 SAR", "oops\n/undo", "bad.example", "€", "x".repeat(121)]) {
      await send("bread 2000", decision({ banter }));
      expect(last()).toMatch(/^Saved bread [^\n]+$/);
    }
    expect(appendExpenseRows).toHaveBeenCalledTimes(9);
  });
  it("keeps the preference across sessions and excludes banter from the prompt when disabled", async () => {
    const command = (text: string) => handleMessage(env, {message_id: 2, chat:{id:1}, from:{id:1}, text}, storage);
    await command("/banter off");
    storage.values.delete("conversation:1:1");
    await command("/banter");
    expect(last()).toContain("is off");
    await send("bread 2000", decision({ banter: line }));
    expect(requests[0]).not.toHaveProperty("text.format.schema.properties.banter");
    expect(last()).not.toContain(line);
    await command("/banter on");
    await send("bread 2000", decision({ banter: line }));
    expect(last()).toContain(line);
    expect(requests).toHaveLength(2);
  });
  it("skips questions, clarifications, people and multi-item purchases", async () => {
    await send("bread", decision({intent:"ask", items:[item("bread",0)], reply:"How much?", banter:line}));
    expect(last()).toBe("How much?");
    await send("2000 RWF", decision({banter:line}));
    expect(last()).not.toContain(line);
    await send("bread and tea 2000 each", decision({items:[item(),item("tea")],banter:line}));
    expect(last()).not.toContain(line);
    await send("sent Lee 20 SAR", decision({items:[{...item("transfer",20,"SAR"),recipient:"Lee"}],banter:line}));
    expect(last()).not.toContain(line);
    expect(appendExpenseRows).toHaveBeenCalledTimes(3);
  });
  it("never delivers an aside or a success message if the append fails", async () => {
    vi.mocked(appendExpenseRows).mockRejectedValueOnce(new Error("write failed"));
    await expect(send("bread 2000",decision({banter:line}))).rejects.toThrow("write failed");
    expect(sendMessage).not.toHaveBeenCalled();
    expect((await getConversation(storage,"1:1")).recentBanter).toBeUndefined();
  });
});

it("adds a newly learned relationship only to the associated item and remembers it", async () => {
  const gift = {...item("art supplies", 45, "SAR"), tags:["Hobbies","art","hobbies"], recipient:"ليلى"};
  await send("45 SAR for art supplies for my sister ليلى and 20 SAR on a bus", decision({
    people:[{name:"ليلى", tags:["Sister", "family"]}],
    items:[gift,{...item("bus",20,"SAR"),tags:["transport", "person:ليلى", "ليلى"]}],
  }));
  const [first,second] = vi.mocked(appendExpenseRows).mock.calls[0]![1];
  expect(first!.tags).toEqual(["hobbies","art","person:ليلى","sister","family"]);
  expect(second!.tags).toEqual(["transport"]);
  await send("45 SAR for ليلى",decision({items:[gift]}));
  expect(vi.mocked(appendExpenseRows).mock.calls[1]![1][0]!.tags).toEqual(first!.tags);
});

describe("saved expense lookups", () => {
  it.each(["HAVE I logged any movies lately", "have i logged any movies lately?"])(
    "repairs existing empty Telegram turns and searches current rows for %s", async input => {
      await storage.put("conversation:1:1", {
        updatedAt: Date.now(), history: [
          {role:"user",content:"hi"},{role:"assistant",content:"hello"},
          {role:"user",content:"  "},{role:"assistant",content:"stale button response"},
          {role:"user",content:"Submitted 1 receipts"},{role:"assistant",content:"Receipt saved."},
        ],
      });
      const filler = Array.from({length: 25}, (_,i) => row({rowNumber:i+10, description:"Tea",tags:["food"]}));
      vi.mocked(listExpenseRows).mockResolvedValue([
        row({rowNumber:2, description:"Matinee", tags:["cinema"], currencyOriginal:"USD", amountOriginal:18}),
        row({rowNumber:3, description:"Premiere", tags:["cinema","movies"], currencyOriginal:"EUR", amountOriginal:12}),
        row({rowNumber:4, description:"Chair", tags:["shopping"]}),
        row({rowNumber:5, description:"Old movie", tags:["movies"], expenseDate:"2026-08-01"}), ...filler,
      ]);
      await send(input, decision({intent:"query",items:[],query:{...decision().query,view:"lookup",
        category:"movies",also_match:["cinema","CINEMA","not a saved tag"],from:"2026-09-02",to:"2026-10-01"}}));
      const messages = requests[0]!.input;
      expect(messages.slice(1).map(m=>m.content)).toEqual(["hi","hello","Submitted 1 receipts","Receipt saved.",input]);
      const answer = vi.mocked(sendMessage).mock.calls.at(-1)![2];
      expect(answer).toMatch(/^Yes, I found 2 saved entries for movies/);
      expect(answer).toContain("Premiere — 12.00 EUR");
      expect(answer).toContain("Matinee — 18.00 USD");
      expect(answer).not.toMatch(/Chair|Old movie|Tea/);
      const saved = await getConversation(storage, "1:1");
      expect(saved.lastListedRows).toEqual([3,2]);
      expect(saved.lastQuery?.alsoMatch).toEqual(["cinema"]);
      expect(saved.history.every(m=>m.content.trim())).toBe(true);
      expect(appendExpenseRows).not.toHaveBeenCalled();
      expect(updateExpenseRow).not.toHaveBeenCalled();
      expect(deleteLastExpenseRow).not.toHaveBeenCalled();
    },
  );
  it("keeps callback-only replies out of history without losing earlier context", async () => {
    await send("hey",decision({intent:"chat",items:[],reply:"Hi!"}));
    await handleMessage(env,{message_id:3,chat:{id:1},from:{id:1},action:"view:expired:list"},storage);
    expect((await getConversation(storage,"1:1")).history.map(t=>t.content)).toEqual(["hey","Hi!"]);
  });
  it("doesn't assume every read is an expense when the user asks about another feature", async () => {
    modelReplies.push(decision({ intent:"other",items:[] }));
    await send("how much is my daily budget?", decision({intent:"settings",items:[],settings:{action:"show_budget"}}));
    expect(requests).toHaveLength(2);
    expect(appendExpenseRows).not.toHaveBeenCalled();
    expect(vi.mocked(sendMessage).mock.calls.at(-1)?.[2]).toMatch(/budget/i);
  });
});
