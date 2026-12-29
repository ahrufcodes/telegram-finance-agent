import { env, exports } from "cloudflare:workers";
import { runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decision, item } from "../fixtures";
import { todayInKigali } from "../../src/fx";
import { monthQuery, runScheduledDigests } from "../../src/digests";

// All external services are fake. These tests exercise the actual Worker and SQLite-backed DO.
let delivered: string[];
let buttons: string[];
let highlights: string[];
let photo: Uint8Array | undefined;
let decisions: unknown[];
let visionCalls: number;
let saved: unknown[][];
let appends: number;
let generationFailures: number;
beforeEach(async()=>{
  buttons = []; highlights = []; photo = undefined;
  decisions = []; visionCalls = 0;
  delivered=[]; saved=[["Logged","Date","What","Tags","Paid in","Amount"]]; appends=0; generationFailures=0;
  await env.KV.put("telegram:menu:v6","ok");
  await env.KV.put("google:access_token","test-token");
  await env.KV.put("sheet:layout:v12","ok");
  await env.KV.put(`fx:v2:${todayInKigali()}`,JSON.stringify({rates:{SAR:3.75},rwfPerUsd:1500,ngnPerUsd:1600,fxDate:todayInKigali(),source:"test"}));
  vi.stubGlobal("fetch",vi.fn(async(url:string,init?:RequestInit)=>{
    if(url.includes("api.telegram.org")&&url.endsWith("/sendMessage")){
      const message = JSON.parse(init?.body as string);
      buttons = message.reply_markup?.inline_keyboard.flat().map((b: {callback_data:string}) => b.callback_data) ?? [];
      highlights = message.entities?.map((e:{offset:number;length:number}) => message.text.slice(e.offset, e.offset + e.length)) ?? [];
      delivered.push(message.text);return Response.json({ok:true});
    }
    if (url.endsWith("/sendPhoto")) {
      const image = (init?.body as FormData).get("photo") as File;
      photo = new Uint8Array(await image.arrayBuffer());
      return Response.json({ok:true});
    }
    if (url.includes("/getFile?")) {
      const id = new URL(url).searchParams.get("file_id");
      return Response.json({ ok: true, result: { file_path: `${id}.jpg` } });
    }
    if (url.includes("api.telegram.org/file/")) return new Response(url);
    if(url.includes("api.telegram.org"))return Response.json({ok:true});
    if(url.includes("sheets.googleapis.com")){
      if(url.includes(":batchUpdate")) {
        const ops = JSON.parse(init?.body as string).requests;
        for(const op of ops) if(op.deleteDimension) saved.splice(op.deleteDimension.range.startIndex, 1);
      }
      if(url.includes(":append")){
        appends++; const values=JSON.parse(init?.body as string).values as unknown[][];
        const start=saved.length+1; saved.push(...values);
        return Response.json({updates:{updatedRange:`Expenses!A${start}:V${start+values.length-1}`}});
      }
      if (init?.method === "PUT" && url.includes("/values/")) {
        const row = Number(decodeURIComponent(url).match(/!B(\d+):/)?.[1]);
        if (row > 1) saved[row - 1] = [saved[row - 1]![0], ...JSON.parse(init.body as string).values[0]];
        return Response.json({});
      }
      if(url.includes("/values/"))return Response.json({values:saved});
      return Response.json({sheets:[{properties:{sheetId:0,title:"Expenses"}}]});
    }
    if(url.includes("api.cohere.com")){
      if(generationFailures>0){
        generationFailures--;
        return Response.json({message:"No valid response generated. Try updating messages"},{status:422});
      }
      const input=JSON.parse(init?.body as string).messages.at(-1).content as string;
      if (Array.isArray(input)) {
        visionCalls++;
        return Response.json({ message: { content: [{ text: "Lunch 50 SAR paid in cash" }] } });
      }
      if (decisions.length) return Response.json({message:{content:[{text:JSON.stringify(decisions.shift())}]}});
      const result=input.startsWith("How much")
        ? decision({intent:"query",items:[],query:{...decision().query,category:"food"}})
        : input === "lunch 37.5 Saudi riyals and coffee 4 USD"
          ? decision({items:[{...item("lunch",37.5,"SAR"),tags:["food"]},item("coffee",4,"USD")]})
          : decision({items:[input.startsWith("taxi")?{...item("taxi",500),tags:["transport"]}:item()]});
      return Response.json({message:{content:[{text:JSON.stringify(result)}]}});
    }
    throw Error(`Unexpected external request: ${new URL(url).hostname}`);
  }));
});
afterEach(()=>vi.unstubAllGlobals());
const request=(id:number,text="/start",secret="test-secret")=>new Request("https://test.local/telegram",{
  method:"POST",headers:{"content-type":"application/json","X-Telegram-Bot-Api-Secret-Token":secret},
  body:JSON.stringify({update_id:id,message:{message_id:id,chat:{id:1},from:{id:1},text}}),
});
describe("Worker routing and durable receipts",()=>{
  it("rejects unauthorized webhooks before reaching the ledger",async()=>{
    expect((await exports.default.fetch(request(100,"/start","wrong"))).status).toBe(403);
    expect(delivered).toEqual([]);
  });
  it("processes a repeated webhook only once",async()=>{
    const responses=await Promise.all([exports.default.fetch(request(101)),exports.default.fetch(request(101))]);
    expect(responses.map(r=>r.status)).toEqual([200,200]);expect(delivered).toHaveLength(1);
    const ledger=env.LEDGER.getByName("test-sheet");
    const receipt=await runInDurableObject(ledger,async(_instance,state)=>state.storage.get<{status:string}>("update:101"));
    expect(receipt?.status).toBe("done");
  });
  it("uses separate durable state for separate ledgers",async()=>{
    const other=env.LEDGER.getByName("another-sheet");
    const receipt=await runInDurableObject(other,async(_instance,state)=>state.storage.get("update:101"));
    expect(receipt).toBeUndefined();
  });
  it("does not replay an interrupted update",async()=>{
    const ledger=env.LEDGER.getByName("test-sheet");
    await runInDurableObject(ledger,async(_instance,state)=>state.storage.put("update:102",{status:"processing",startedAt:Date.now()}));
    await exports.default.fetch(request(102,"/undo"));
    expect(delivered).toHaveLength(1);expect(delivered[0]).toContain("haven't replayed");
  });
});


it("handles concurrent expenses, a duplicate delivery, and a subsequent spending question",async()=>{
  await Promise.all([
    exports.default.fetch(request(1001,"bread 2000")),
    exports.default.fetch(request(1002,"taxi 500")),
    exports.default.fetch(request(1001,"bread 2000")),
  ]);
  expect(appends).toBe(2);
  expect(saved.slice(1).map(row=>row[2]).sort()).toEqual(["bread","taxi"]);
  expect(delivered.filter(message=>message.startsWith("Saved "))).toHaveLength(2);
  await exports.default.fetch(request(1003,"How much did I spend on food?"));
  expect(appends).toBe(2);
  expect(delivered.at(-1)).toContain("2,000 RWF on food across your saved history, across 1 expense");
});

it("answers a spending question after a model generation failure without changing the ledger",async()=>{
  await exports.default.fetch(request(2001,"bread 2000"));
  const before=structuredClone(saved);
  generationFailures=1;
  await exports.default.fetch(request(2002,"How much did I spend on food?"));
  expect(generationFailures).toBe(0);
  expect(delivered.at(-1)).toContain("2,000 RWF on food across your saved history, across 1 expense");
  expect(delivered.some(message=>message.includes("couldn't finish"))).toBe(false);
  expect(saved).toEqual(before);
  expect(appends).toBe(1);
});

it("saves a mixed-currency receipt, reads its original currency back, and totals the converted amounts", async () => {
  await exports.default.fetch(request(3001, "lunch 37.5 Saudi riyals and coffee 4 USD"));
  expect(saved[1]?.slice(4, 9)).toEqual(["SAR", 37.5, 15000, 16000, 10]);
  expect(saved[1]?.[14]).toBe(3.75);
  expect(delivered.at(-1)).toContain("37.50 SAR · 4.00 USD");
  await exports.default.fetch(request(3002, "How much did I spend on food?"));
  expect(delivered.at(-1)).toContain("15,000 RWF");
});

async function chat(id: number, text: string, model?: unknown) {
  if (model) decisions.push(model);
  await exports.default.fetch(request(id, text));
  return delivered.at(-1);
}

it("tracks a Saudi trip across chat turns and warns once at each daily threshold", async () => {
  const today = todayInKigali();
  const trip = { action: "start_trip", name: "Saudi Arabia", currency: "SAR", from: today, to: today };
  expect(await chat(4001, "I'm in Saudi Arabia through today", decision({
    intent: "settings", settings: trip, items: [],
  }))).toContain("default to SAR");
  expect(await chat(4002, "set my daily budget to 150 SAR", decision({
    intent: "settings", settings: { action: "set_budget", amount: 150, currency: "SAR" }, items: [],
  }))).toContain("Daily budget set");
  expect(appends).toBe(0);
  const purchase = (amount: number, payment: string, currency = "DEFAULT") => decision({
    items: [{ ...item("taxi", amount, currency), payment_method: payment, expense_date: today, tags: ["transport"] }],
  });
  expect(await chat(4003, "taxi 120 cash", purchase(120, "cash"))).toContain("reached 80%");
  expect(saved[1]?.slice(15,18)).toEqual(["cash", "Saudi Arabia", ""]);
  expect(saved[1]?.slice(4, 6)).toEqual(["SAR", 120]);
  expect(await chat(4004, "taxi 5 by card", purchase(5, "card"))).not.toContain("reached");
  expect(await chat(4005, "taxi 8 USD by card", purchase(8, "card", "USD"))).toContain("reached 100%");
  expect(saved[3]?.[4]).toBe("USD");
  expect(await chat(4006, "/budget")).toContain("155.00 SAR");
  expect(await chat(4007, "Show my cash payments in SAR", decision({
    intent: "query", query: { ...decision().query, view: "list", paid_in: "SAR", currency: "SAR", payment_method: "cash" },
  }))).toContain("120.00 SAR · Cash");
  expect(await chat(4008, "How much did I spend on my Saudi trip?", decision({
    intent: "query", query: { ...decision().query, trip: "Saudi Arabia", currency: "SAR" },
  }))).toContain("155.00 SAR");
  expect(await chat(4009, "/month")).toContain("Transport — 62,000 RWF (3)");
  await chat(4010, "/trip off");
  await chat(4011, "/budget off");
  expect(await chat(4012, "taxi 500 by MoMo", purchase(500, "momo"))).toContain("500 RWF · MoMo");
  expect(saved[4]?.[16]).toBe("");
  expect(await chat(4013, "/budget")).toContain("Try /budget");
});

it("keeps the trip and original quote when changing the payment method", async () => {
  await chat(4101, `/trip SAR ${todayInKigali()} Saudi Arabia`);
  await chat(4102, "coffee 12", decision({
    items: [{ ...item("coffee", 12, "DEFAULT"), expense_date: todayInKigali() }],
  }));
  await chat(4103, "actually that was a bank transfer", decision({
    intent: "edit", edit: { ...decision().edit, payment_method: "transfer" }, target_row: 2,
  }));
  expect(saved[1]?.slice(14,18)).toEqual([3.75, "transfer", "Saudi Arabia", ""]);
  expect(appends).toBe(1);
});

async function sendPhoto(id: number, fileId: string, caption = "") {
  const update = request(id);
  const body = await update.json<{message: Record<string, unknown>}>();
  delete body.message.text;
  body.message.photo = [{file_id: fileId, width: 450, height: 650}];
  body.message.caption = caption;
  await exports.default.fetch(new Request(update.url, {
    method: "POST", headers: update.headers, body: JSON.stringify(body),
  }));
}

it("skips exact and recompressed receipts and honors an explicit save-again caption", async () => {
  const receipt = decision({ items: [{...item("Lunch", 50, "SAR"), payment_method: "cash"}] });
  decisions.push(receipt);
  await sendPhoto(4201, "receipt");
  expect(appends).toBe(1);
  expect(saved[1]?.[17]).toMatch(/^[a-f0-9]{64}\.[a-f0-9]{64}$/);
  await sendPhoto(4202, "receipt");
  expect(delivered.at(-1)).toContain("previous entry");
  expect(visionCalls).toBe(1);
  decisions.push(receipt);
  await sendPhoto(4203, "resized");
  expect(visionCalls).toBe(2);
  expect(delivered.at(-1)).toContain("previous entry");
  expect(appends).toBe(1);
  decisions.push(receipt);
  await sendPhoto(4204, "receipt", "save again");
  expect(appends).toBe(2);
});

it("carries a receipt fingerprint across a clarification", async () => {
  decisions.push(decision({intent: "ask", items: [], reply: "Which currency?"}));
  await sendPhoto(4301, "unclear");
  await chat(4302, "Saudi riyals", decision({continues_receipt:"yes", items:[item("Lunch",50,"SAR")]}));
  await sendPhoto(4303, "unclear");
  expect(appends).toBe(1);
  expect(delivered.at(-1)).toContain("previous entry");
});

const finance = (...entries: object[]) => decision({ intent: "finance", items: [], finance: entries });
async function tap(id: number, data: string, user = 1) {
  const req = request(id);
  await exports.default.fetch(new Request(req, { body: JSON.stringify({
    update_id: id, callback_query: { id: String(id), from: { id: user }, data,
      message: { message_id: id, chat: { id: 1 }, from: { id: 42 } } },
  }) }));
  return delivered.at(-1);
}

it("keeps wallet and exchange entries separate, and reconciles a split bill with a repayment", async () => {
  const today = todayInKigali();
  await chat(5000, "I have 2000 SAR cash and 500 USD in the bank", finance(
    { kind: "balance", amount: 2000, currency: "SAR", wallet: "cash" },
    { kind: "balance", amount: 500, currency: "USD", wallet: "bank" }));
  await chat(5001, "Exchanged 100 USD from bank for 374 SAR cash", finance({
    kind: "exchange", amount: 100, currency: "USD", wallet: "bank", other_amount: 374, other_currency: "SAR", other_wallet: "cash",
  }));
  expect(await chat(5002, "/wallets")).toContain("2,374.00 SAR");
  expect(await chat(5003, "/wallets")).toContain("400.00 USD");
  expect(appends).toBe(0);
  const confirmation = await chat(5004, "Dinner was 180 SAR cash split with Casey. I paid it all", decision({
    items: [{ ...item("Dinner", 180, "SAR"), expense_date: today, split_count: 2, fronted_for: "Casey", payment_method: "cash" }],
  }));
  expect(confirmation).toContain("90.00 SAR");
  expect(saved[1]?.slice(19, 22)).toEqual([2, 180, "Casey"]);
  expect(await chat(5005, "/wallets")).toContain("2,194.00 SAR");
  expect(await chat(5006, "/debts")).toContain("Casey owes you 90.00 SAR");
  await chat(5007, "Casey paid me back 90 SAR in cash", finance({ kind: "collect", name: "Casey", amount: 90, currency: "SAR", wallet: "cash" }));
  expect(await chat(5008, "/debts")).toContain("No outstanding");
  expect(await chat(5009, "/wallets")).toContain("2,284.00 SAR");
  expect(await chat(5010, "/undo")).toContain("recorded repayment");
  expect(saved).toHaveLength(2);
  await chat(5011, "/undo_money");
  expect(await chat(5012, "/undo")).toContain("Removed Dinner");
  expect(await chat(5013, "/wallets")).toContain("2,374.00 SAR");
  expect(appends).toBe(1);
});

it("binds edit and undo to their expense, checks sender and prevents stale deletions", async () => {
  await chat(5100, "bread 2000");
  const [edit, undo, today] = buttons;
  expect(buttons).toEqual([`edit:${saved[1]?.[18]}`, `undo:${saved[1]?.[18]}`, "today"]);
  await tap(5101, undo!, 99);
  expect(saved).toHaveLength(2);
  await chat(5102, "taxi 500");
  const lastUndo = buttons[1]!;
  expect(await tap(5103, undo!)).toContain("Nothing removed");
  expect(await tap(5104, edit!)).toContain("change for bread");
  expect(await chat(5105, "2500", decision({intent: "edit", items: [], target_row: 2, edit: { amount: 2500 }}))).toContain("2,500 RWF");
  expect(saved[1]?.[5]).toBe(2500);
  expect(buttons[0]).toEqual(edit);
  await tap(5106, today!);
  expect(await tap(5107, lastUndo)).toContain("Removed taxi");
  await tap(5108, lastUndo);
  expect(saved).toHaveLength(2);
  expect(saved[1]?.[2]).toBe("bread");
});

it("delivers a renewal through a real Durable Object alarm and confirms only once", async () => {
  const ledger = env.LEDGER.getByName("test-sheet");
  const scheduled = await chat(5200, "Track Netflix $10 monthly on January 1", finance({
    kind: "subscribe", name: "Netflix", amount: 10, currency: "USD", frequency: "monthly", date: "2099-01-01", wallet: "bank",
  }));
  expect(scheduled).toContain("Scheduled");
  expect(await chat(5201, "/subscriptions")).toContain("Netflix");
  await runInDurableObject(ledger, async (_instance, state) => {
    const data = await state.storage.get<{date:string}[]>("schedules");
    data![0]!.date = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    await state.storage.put("schedules", data);
  });
  expect(await runDurableObjectAlarm(ledger)).toBe(true);
  expect(delivered.at(-1)).toContain("Netflix is due");
  const pay = buttons[0]!;
  expect(pay).toMatch(/^paid:/);
  expect(appends).toBe(0);
  expect(await tap(5202, pay)).toContain("Saved Netflix");
  await tap(5203, pay);
  expect(appends).toBe(1);
  expect(saved[1]?.slice(4,6)).toEqual(["USD", 10]);
  expect(await chat(5204, "Stop reminders for Netflix", finance({kind:"stop", name:"Netflix"}))).toContain("Stopped");
  expect(await runInDurableObject(ledger, (_instance, state) => state.storage.getAlarm())).toBeNull();
});

it("renders a PNG with text totals inside the Worker", async () => {
  await chat(5300, "bread 2000");
  expect(await chat(5301, "/chart 2026-10")).toContain("Food · 2,000 RWF · 100%");
  expect(Array.from(photo?.slice(0,8) ?? [])).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  expect(photo!.length).toBeGreaterThan(5000);
  expect(appends).toBe(1);
});

it("keeps inline drill-downs scoped to the original saved report after another question", async () => {
  const today = todayInKigali();
  const q = { ...monthQuery(today.slice(0, 7))!, currency:"SAR", view:"total" };
  await chat(5401, "Lunch 20 SAR and bus 10 SAR", decision({items:[
    {...item("Lunch",20,"SAR"),tags:["food"],expense_date:today},
    {...item("Bus",10,"SAR"),tags:["transport"],expense_date:today},
  ]}));
  const result = await chat(5402, "How much have I spent this month in SAR?", decision({
    intent:"query",items:[],query:q,reply:"You spent 700 dollars.",
  }));
  expect(result).toContain("30.00 SAR");
  expect(result).not.toContain("700");
  expect(highlights).toEqual(["30.00 SAR","Where it went"]);
  const list = buttons.find(b => b.endsWith(":list"))!;
  expect(buttons.some(b => b.endsWith(":chart"))).toBe(true);
  await chat(5403, "Only food?", decision({intent:"query",query:{...q,category:"food"},items:[]}));
  const entries = await tap(5404, list);
  expect(entries).toContain("Lunch");
  expect(entries).toContain("Bus");
  expect(await tap(5405, list.replace(":list",":undo"))).toContain("expired");
  expect(appends).toBe(1);
  expect(saved).toHaveLength(3);
});

it("combines real Durable Object preferences and scheduled reminders in a read-only check-in", async () => {
  const next = new Date(Date.now() + 4 * 3600000).toISOString();
  await chat(5501, "/budget 100 SAR");
  await chat(5502, "Remind me about rent in two hours", finance({
    kind:"remind", name:"Pay rent", date:next.slice(0,10), time:next.slice(11,16), frequency:"once",
  }));
  const digest = await chat(5503,"Give me a quick check-in", decision({intent:"briefing", items:[]}));
  expect(digest).toContain("100.00 SAR left");
  expect(digest).toContain("Pay rent");
  expect(digest).toContain("Next 24 hours");
  delivered = [];
  await runScheduledDigests(env);
  await runScheduledDigests(env);
  expect(delivered.filter(t => t.includes("Pay rent"))).toHaveLength(1);
  expect(delivered[0]).toContain("100.00 SAR left");
  expect(appends).toBe(0);
});
