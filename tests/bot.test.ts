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
  return {...original,getDailyFx:vi.fn(async()=>({rwfPerUsd:1500,ngnPerUsd:1600,fxDate:"2026-10-01",source:"test"}))};
});
import { handleMessage } from "../src/bot";
import { appendExpenseRows, updateExpenseRow, listExpenseRows, deleteLastExpenseRow } from "../src/sheets";
import { sendMessage, sendStatus } from "../src/telegram";
import { getConversation } from "../src/session";
import { decision, item, row, MemoryStorage } from "./fixtures";
const env={TELEGRAM_BOT_TOKEN:"fake",COHERE_API_KEY:"fake",COHERE_CHAT_MODEL:"test",KNOWN_PEOPLE_JSON:"{}"} as Env;
let storage:MemoryStorage;
let requests:Array<{messages:Array<{role:string;content:string}>}>;
let modelReplies:unknown[];
async function send(text:string,reply:unknown=decision()){
  modelReplies.push(reply);
  await handleMessage(env,{message_id:1,chat:{id:1},from:{id:1},text},storage);
}
beforeEach(()=>{
  vi.clearAllMocks();storage=new MemoryStorage();requests=[];modelReplies=[];
  vi.mocked(listExpenseRows).mockResolvedValue([row()]);
  vi.stubGlobal("fetch",vi.fn(async(_url,opts)=>{
    requests.push(JSON.parse(opts.body));return Response.json({message:{content:[{text:JSON.stringify(modelReplies.shift())}]}});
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
    expect(requests[1]!.messages.some(m=>m.content==="Was that RWF, naira, or dollars?")).toBe(true);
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
    expect(requests[1]!.messages.some(m=>m.content==="I bought bread")).toBe(true);
    expect(requests[2]!.messages.some(m=>m.role==="assistant"&&m.content.startsWith("Saved bread"))).toBe(true);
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
    expect(requests[1]!.messages[0]!.content).toContain('"category":"food"');
    expect(sendMessage).toHaveBeenLastCalledWith("fake",1,expect.stringContaining("in September 2026"),{throwOnError:true});
    expect(appendExpenseRows).not.toHaveBeenCalled();
  });
});

it("remembers explicit people hints in durable storage for later messages",async()=>{
  await send("Alex is my brother",decision({intent:"chat",items:[],people:[{name:"Alex",tags:["brother","family"]}],reply:"Remembered Alex as your brother."}));
  await send("bread 2000");
  expect(requests[1]!.messages[0]!.content).toContain("alex: brother, family, alex");
  expect(await storage.get("people:1")).toEqual({alex:["brother","family","alex"]});
});

it("lets acknowledgements and reactions use the conversation without nagging about a draft",async()=>{
  await send("bought bread",decision({intent:"ask",items:[item("bread",0)],reply:"How much was it?"}));
  await send("thanks",decision({intent:"chat",items:[],reply:"You're welcome!"}));
  expect(sendMessage).toHaveBeenLastCalledWith("fake",1,"You're welcome!",{throwOnError:true});
  expect((await getConversation(storage,"1:1")).pending?.question).toBe("How much was it?");
  expect(requests[1]!.messages.some(message=>message.content==="How much was it?")).toBe(true);
  expect(sendStatus).not.toHaveBeenCalled();
  expect(appendExpenseRows).not.toHaveBeenCalled();
});

it("retains verified answers and displayed row order for reactions and 'the first one'",async()=>{
  vi.mocked(listExpenseRows).mockResolvedValue([row({rowNumber:2}),row({rowNumber:3})]);
  await send("show my food spending",decision({intent:"query",query:{...decision().query,category:"food",view:"list"}}));
  expect((await getConversation(storage,"1:1")).lastListedRows).toEqual([3,2]);
  await send("that's a lot",decision({intent:"chat",items:[],reply:"Want to look at which entries made up most of it?"}));
  expect(requests[1]!.messages[0]!.content).toContain("12,000 RWF");
  expect(requests[1]!.messages[0]!.content).toContain("[3,2]");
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
