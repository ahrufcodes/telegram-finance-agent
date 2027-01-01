import { completion, modelReply, visionReply } from "../openai-fixtures";
import { env, exports } from "cloudflare:workers";
import { runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decision, item } from "../fixtures";
import { applyAppend } from "../sheets-fixture";
import { todayInKigali } from "../../src/fx";
import { calendarDate } from "../../src/calendar";
import { monthQuery, runScheduledDigests } from "../../src/digests";

// All external services are fake. These tests exercise the actual Worker and SQLite-backed DO.
let delivered: string[];
let buttons: string[];
let highlights: string[];
let photo: Uint8Array | undefined;
let matchPrompts: string[];
let matchReplies: unknown[];
let loseLinkResponse: boolean;
let decisions: unknown[];
let visionCalls: number;
let visionText: string;
let visionResults: string[];
let jointResponses: string[];
let pairReads: string[][];
let scopeReplies: unknown[];
let photoPrompts: {role:string; content:string}[][];
let saved: unknown[][];
let appends: number;
let generationFailures: number;
let summaryFailures: number;
beforeEach(async()=>{
  // Vitest reuses the local SQLite object across cases, even though our fake
  // sheet resets. Give each scenario its own empty inbox, history and alarm.
  await runInDurableObject(env.LEDGER.getByName("test-sheet"),async(_,state)=>{
    await state.storage.deleteAlarm();
    await state.storage.deleteAll();
  });
  // KV is also shared between cases. Do not let a previous check-in suppress this one.
  for (const { name } of (await env.KV.list({prefix:"digest:"})).keys) await env.KV.delete(name);
  buttons = []; highlights = []; photo = undefined;
  jointResponses = []; pairReads = []; scopeReplies = [];
  visionResults = []; photoPrompts = []; summaryFailures = 0;
  matchPrompts = []; matchReplies = []; loseLinkResponse = false;
  decisions = []; visionCalls = 0; visionText = "RECEIPT_CURRENCY: SAR\nLunch 50 SAR paid in cash";
  delivered=[]; saved=[["Logged","Date","What","Tags","Paid in","Amount"]]; appends=0; generationFailures=0;
  await env.KV.put("telegram:menu:v9","ok");
  await env.KV.put("google:access_token","test-token");
  await env.KV.put("sheet:layout:v12:summary-v2","ok");
  await env.KV.put(`fx:v2:${todayInKigali()}`,JSON.stringify({rates:{SAR:3.75,CAD:1.35,JPY:155},rwfPerUsd:1500,ngnPerUsd:1600,fxDate:todayInKigali(),source:"test"}));
  vi.stubGlobal("fetch",vi.fn(async(url:string,init?:RequestInit)=>{
    if(url.includes("api.telegram.org")&&url.endsWith("/sendMessage")){
      const message = JSON.parse(init?.body as string);
      if (summaryFailures > 0) {
        summaryFailures--;
        return Response.json({ok:false},{status:503});
      }
      buttons = message.reply_markup?.inline_keyboard.flat().map((b: {callback_data:string}) => b.callback_data) ?? [];
      highlights = message.entities?.map((e:{offset:number;length:number}) => message.text.slice(e.offset, e.offset + e.length)) ?? [];
      delivered.push(message.text);return Response.json({ok:true,result:{message_id:700000+delivered.length}});
    }
    if (url.endsWith("/sendPhoto")) {
      const image = (init?.body as FormData).get("photo") as File;
      photo = new Uint8Array(await image.arrayBuffer());
      return Response.json({ok:true});
    }
    if (url.includes("/getFile?")) {
      const id = new URL(url).searchParams.get("file_id");
      return Response.json({ ok: true, result: { file_path: id === "voice" ? "voice.ogg" : `${id}.jpg` } });
    }
    if (url.endsWith("/voice.ogg")) return new Response(new Uint8Array(512));
    if (url.includes("api.telegram.org/file/")) return new Response(url);
    if(url.includes("api.telegram.org"))return Response.json({ok:true});
    if(url.includes("sheets.googleapis.com")){
      if(url.includes(":batchUpdate")) {
        const ops = JSON.parse(init?.body as string).requests;
        for (const op of ops) {
          if (op.appendCells) {
            appends++;
            return Response.json(applyAppend(saved, op.appendCells));
          }
          if (op.deleteDimension) saved.splice(op.deleteDimension.range.startIndex, 1);
          if (op.updateCells?.start?.columnIndex === 17) {
            saved[op.updateCells.start.rowIndex]![17] = op.updateCells.rows[0].values[0].userEnteredValue.stringValue;
          }

        }
        if (loseLinkResponse && ops.some((op: any) => op.updateCells?.start?.columnIndex === 17)) {
          loseLinkResponse = false;
          throw new Error("lost response");
        }
      }
      if (init?.method === "PUT" && url.includes("/values/")) {
        const row = Number(decodeURIComponent(url).match(/!B(\d+):/)?.[1]);
        if (row > 1) saved[row - 1] = [saved[row - 1]![0], ...JSON.parse(init.body as string).values[0]];
        return Response.json({});
      }
      if(url.includes("/values/"))return Response.json({values:saved});
      return Response.json({sheets:[{properties:{sheetId:0,title:"Expenses"}}]});
    }
    // Run workerd's actual request validation before returning a fake model response.
    // A plain fetch mock accepts options that the deployed compatibility date rejects.
    if (url.startsWith("https://api.openai.com/")) {
      const outgoing = new Request(url, init);
      expect(outgoing.redirect).toBe("manual");
    }
    if (url==="https://api.openai.com/v1/audio/transcriptions") return Response.json({text:"Both are SAR"});
    if(url==="https://api.openai.com/v1/responses"){
      const payload = JSON.parse(init?.body as string);
      if(payload.text.format.schema?.properties?.pair_reply){
        const reply = scopeReplies.shift() ?? {pair_reply:"unrelated",quote:"",currency:""};
        return completion(reply);
      }
      if(payload.text.format.schema?.properties?.receipt_match){
        matchPrompts.push(payload.input.at(-1).content);
        const result=matchReplies.shift() ?? {receipt_match:"different",candidate:0};
        if (result==="offline") return Response.json({},{status:401});
        return completion(result);
      }
      if(generationFailures>0){
        generationFailures--;
        return Response.json({error:{message:"Unavailable"}},{status:503});
      }
      const input=payload.input.at(-1).content as string;
      if (Array.isArray(input)) {
        const images = input.filter(part=>part.type==="input_image");
        if (images.length===2) {
          pairReads.push(images.map(part=>atob(part.image_url.split(",")[1]).split("/").at(-1)!));
          const text = jointResponses.shift();
          if (!text) return Response.json({}, {status:400});
          return visionReply(text,payload.text.format);
        }
        visionCalls++;
        const text = visionResults.shift() ?? visionText;
        if (!text) return Response.json({}, {status:400});
        if (text === "TEMPORARY") return Response.json({}, {status:503});
        return visionReply(text,payload.text.format);
      }
      if (input.startsWith("Receipt extraction")) photoPrompts.push(payload.input);
      if (decisions.length) return modelReply(decisions.shift(),payload.text.format);
      const result=input.startsWith("How much")
        ? decision({intent:"query",items:[],query:{...decision().query,category:"food"}})
        : input === "lunch 37.5 Saudi riyals and coffee 4 USD"
          ? decision({items:[{...item("lunch",37.5,"SAR"),tags:["food"]},item("coffee",4,"USD")]})
          : decision({items:[input.startsWith("taxi")?{...item("taxi",500),tags:["transport"]}:item()]});
      return modelReply(result,payload.text.format);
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


it("keeps a purchase aligned after gaps and an optional final column, even on redelivery", async () => {
  const prior = ["logged", "2026-10-01", "book", "shopping", "USD", 8];
  prior[21] = "optional";
  saved.push([], prior);
  const model = decision({ items: [{ ...item("sandwich", 17, "SAR"), tags: ["food"] }] });
  expect(await chat(19300, "sandwich 17 SAR", model)).toContain("Saved ");
  await exports.default.fetch(request(19300, "sandwich 17 SAR"));
  expect(appends).toBe(1);
  expect(saved).toHaveLength(4);
  expect(saved[3]!.slice(0, 6)).toEqual([expect.any(String), "2026-10-01", "sandwich", expect.stringContaining("food"), "SAR", 17]);
  expect(saved[3]![18]).toBeTruthy();
  expect(saved[2]).toEqual(prior);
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

it("answers a recent purchase lookup before and after /cancel through the webhook", async () => {
  await chat(1900, "bread 2000");
  const before = structuredClone(saved);
  const lookup = decision({intent:"query", items:[], query:{...decision().query,
    from:"2026-09-02", to:"2026-10-01", view:"lookup", category:"groceries", also_match:["food"]}});
  for (const id of [1901, 1903]) {
    const answer = await chat(id, "did i save any groceries recently?", lookup);
    expect(answer).toContain("Yes, I found 1 saved entry");
    expect(answer).toContain("bread — 2,000 RWF");
    expect(buttons.some(button => button.endsWith(":list"))).toBe(true);
    if (id === 1901) await chat(1902, "/cancel");
  }
  expect(saved).toEqual(before);
  expect(appends).toBe(1);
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
  const today = calendarDate(Date.now(), "Asia/Riyadh");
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
  expect(await chat(4009, "/month")).toContain("Transport — 155.00 SAR (3)");
  expect(await chat(4014, "/today")).toContain("about 155.00 SAR");
  expect(await chat(4015, "/digest")).toContain("155.00 SAR");
  await runScheduledDigests(env);
  expect(delivered.some(t => t.includes("Your day") && t.includes("155.00 SAR"))).toBe(true);
  await chat(4010, "/trip off");
  await chat(4011, "/budget off");
  expect(await chat(4012, "taxi 500 by MoMo", purchase(500, "momo"))).toContain("500 RWF · MoMo");
  expect(saved[4]?.[16]).toBe("");
  expect(await chat(4013, "/budget")).toContain("Try /budget");
});

it("keeps the trip and original quote when changing the payment method", async () => {
  await chat(4101, `/trip SAR ${calendarDate(Date.now(), "Asia/Riyadh")} Saudi Arabia`);
  await chat(4102, "coffee 12", decision({
    items: [{ ...item("coffee", 12, "DEFAULT"), expense_date: calendarDate(Date.now(), "Asia/Riyadh") }],
  }));
  await chat(4103, "actually that was a bank transfer", decision({
    intent: "edit", edit: { ...decision().edit, payment_method: "transfer" }, target_row: 2,
  }));
  expect(saved[1]?.slice(14,18)).toEqual([3.75, "transfer", "Saudi Arabia", ""]);
  expect(appends).toBe(1);
});

async function sendPhoto(id: number, fileId: string, caption = "") {
  await queuePhoto(id, fileId, caption);
  await drainPhotos();
}

async function drainPhotos() {
  const ledger = env.LEDGER.getByName("test-sheet");
  for (let i = 0; i < 25; i++) {
    const queued = await runInDurableObject(ledger, async (_instance, state) => {
      const next = (await state.storage.list<{due:number}>({prefix:"photo-batch:",limit:1})).entries().next().value;
      if (!next) return false;
      await state.storage.put(next[0], {...next[1],due:0});
      return true;
    });
    if (!queued) return;
    expect(await runDurableObjectAlarm(ledger)).toBe(true);
  }
  throw Error("Photo queue did not drain");
}

async function queuePhoto(id: number, fileId: string, caption = "", album?: string) {
  const update = request(id);
  const body = await update.json<{message: Record<string, unknown>}>();
  delete body.message.text;
  body.message.photo = [{file_id: fileId, width: 450, height: 650}];
  body.message.caption = caption;
  body.message.media_group_id = album;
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
  visionText = "RECEIPT_CURRENCY: UNCLEAR\nLunch 50";
  await sendPhoto(4301, "unclear");
  await chat(4302, "Saudi riyals", decision({continues_receipt:"yes", items:[item("Lunch",50,"SAR")],
    receipt_evidence: {source:"user_currency",country:"",quote:"Saudi riyals",currency:"SAR",confidence:"high"}}));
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

it("reconsiders a needless payment question without repeating vision, storing a guessed method", async () => {
  const items = [item("Lunch", 50, "SAR")];
  visionText = "RECEIPT_CURRENCY: SAR\nLunch 50 SAR";
  decisions.push(decision({intent:"ask",items,reply:"What was the mode of payment?"}),decision({items}));
  await sendPhoto(9601, "no-method");
  expect(visionCalls).toBe(1);
  expect(appends).toBe(1);
  expect(saved[1]?.[15]).toBe("");
  expect(delivered.join(" ")).not.toContain("mode of payment");
});

it("uses Dammam for an unmarked itemized receipt even when the parser first asks for currency", async () => {
  visionText = "RECEIPT_CURRENCY: NOT_PRINTED\nMERCHANT_LOCATION: Dammam\nLunch 35, tea 5";
  const items = [item("Lunch",35,""),item("Tea",5,"DEFAULT")];
  const receipt_evidence = {source:"merchant",country:"SA",quote:"Dammam",currency:"",confidence:"high"};
  decisions.push(decision({intent:"ask",items,receipt_evidence,reply:"What currency is this receipt in?"}),decision({items}));
  await sendPhoto(9701, "cafe-order");
  expect(visionCalls).toBe(1);
  expect(appends).toBe(1);
  expect(saved.slice(1).map(r=>[r[4],r[5],r[15]])).toEqual([["SAR",35,""],["SAR",5,""]]);
  expect(delivered.at(-1)).toContain("40.00 SAR");
  expect(delivered.join(" ")).not.toContain("What currency");
  await chat(9702,"bread 2000",decision({items:[item("bread",2000,"DEFAULT")]}));
  expect(saved[3]?.[4]).toBe("RWF");
});

it("keeps the original receipt when a city answers a pending currency question", async () => {
  visionText = "RECEIPT_CURRENCY: NOT_PRINTED\nMERCHANT_LOCATION: UNKNOWN\nLunch 35";
  decisions.push(decision({intent:"ask",items:[],reply:"Which currency?"}));
  await sendPhoto(9801, "pending-city");
  expect(appends).toBe(0);
  await chat(9802, "Osaka", decision({continues_receipt:"yes",items:[item("Lunch",35,"")],
    receipt_evidence:{source:"user_location",country:"JP",quote:"Osaka",currency:"",confidence:"high"}}));
  expect(appends).toBe(1);
  expect(saved[1]?.[4]).toBe("JPY");
  expect(delivered.at(-1)).toContain("Japan");
});

it("does not turn an ambiguous receipt into a local-currency purchase",async()=>{
  visionText = "MERCHANT_LOCATION: UNKNOWN\nRECEIPT_CURRENCY: UNCLEAR\nLunch 50";
  decisions.push(decision({items:[item("Lunch",50,"DEFAULT")]}));
  await sendPhoto(9901,"unknown-currency");
  expect(appends).toBe(0);
  expect(delivered.at(-1)).toMatch(/currency/);
});

it("uses local dollars for a grounded branch and preserves the blank payment method", async () => {
  visionText = "RECEIPT_CURRENCY: SHARED\nCURRENCY_MARK: $\nMERCHANT_LOCATION: Montréal, QC\nTea $5";
  decisions.push(decision({items:[item("Tea",5,"USD")],
    receipt_evidence:{source:"merchant",country:"CA",quote:"Montréal, QC",currency:"",confidence:"high"}}));
  await sendPhoto(9911, "tea");
  expect(saved[1]?.[4]).toBe("CAD");
  expect(saved[1]?.[15]).toBe("");
  expect(delivered.at(-1)).toContain("Canada");
  expect(visionCalls).toBe(1);
});

it("asks before saving an unsupported guess, then accepts a currency reply without rereading the image", async () => {
  visionText = "RECEIPT_CURRENCY: SHARED\nCURRENCY_MARK: $\nMERCHANT_LOCATION: UNKNOWN\nTea $5";
  decisions.push(decision({items:[item("Tea",5,"USD")]}));
  await sendPhoto(9921, "dollars");
  expect(appends).toBe(0);
  expect(delivered.at(-1)).toContain("city or country");
  await chat(9922,"CAD");
  expect(appends).toBe(1);
  expect(saved[1]?.[4]).toBe("CAD");
  expect(visionCalls).toBe(1);
});

it("remembers the currency while clarifying the total on the same receipt", async () => {
  visionText = "RECEIPT_CURRENCY: NOT_PRINTED\nMERCHANT_LOCATION: UNKNOWN\nLunch, amount unreadable";
  decisions.push(decision({intent:"ask",items:[],reply:"Which currency?"}));
  await sendPhoto(9931,"two-details");
  await chat(9932,"CAD",decision({intent:"ask",continues_receipt:"yes",items:[],reply:"How much was lunch?"}));
  expect(appends).toBe(0);
  await chat(9933,"35",decision({continues_receipt:"yes",items:[item("Lunch",35,"DEFAULT")]}));
  expect(appends).toBe(1);
  expect(saved[1]?.slice(4,6)).toEqual(["CAD",35]);
  expect(visionCalls).toBe(1);
});

it("keeps a currency question phrased as chat attached to the original receipt", async () => {
  visionText = "RECEIPT_CURRENCY: NOT_PRINTED\nMERCHANT_LOCATION: UNKNOWN\nLunch 40";
  decisions.push(decision({intent:"chat",items:[],reply:"What currency did you pay in?"}));
  await sendPhoto(9941,"chat-question");
  expect(delivered.at(-1)).toContain("city or country");
  expect(appends).toBe(0);
  await chat(9942,"CAD",decision({continues_receipt:"yes",items:[item("Lunch",40,"")]}));
  expect(saved[1]?.[4]).toBe("CAD");
});

it("accepts ten photos and a webhook retry before starting OCR, and returns one ordered summary",async()=>{
  await chat(10000,"taxi 500");
  delivered.length=0;
  for (let n=1;n<=10;n++) decisions.push(decision({items:[item("Cafe "+n,n,"SAR")]}));
  await Promise.all([4,2,3,1,9,5,7,6,8,10,4].map(n=>queuePhoto(10000+n,"cafe-"+n,"","album-a")));
  expect(visionCalls).toBe(0);
  expect(delivered).toEqual([]);
  await drainPhotos();
  expect(visionCalls).toBe(10);
  expect(appends).toBe(11);
  expect(delivered).toHaveLength(1);
  expect(delivered[0]).toContain("Saved 10 of 10 receipts separately");
  expect(delivered[0]).toContain("55.00 SAR");
  expect(delivered[0]).not.toContain("?");
  expect(new Set(saved.slice(2).map(row=>row[17])).size).toBe(10);
  expect(photoPrompts).toHaveLength(10);
  for (const messages of photoPrompts) {
    expect(messages.map(m=>m.role)).toEqual(["system","user"]);
    expect(messages[0]!.content).not.toMatch(/taxi|Pending draft|Cafe /i);
  }
  await queuePhoto(10001,"cafe-1","","album-a");
  await drainPhotos();
  expect(appends).toBe(11);
});

it("groups unalbumed bursts, skips duplicates and continues after a failed image",async()=>{
  await queuePhoto(10101,"coffee");
  await queuePhoto(10102,"coffee");
  await queuePhoto(10103,"bad-scan");
  await queuePhoto(10104,"bus");
  visionResults=[visionText,"",visionText];
  decisions.push(decision({items:[item("Coffee",5,"SAR")]}),decision({items:[item("Bus",8,"SAR")]}));
  await drainPhotos();
  expect(appends).toBe(2);
  expect(visionCalls).toBe(3);
  expect(delivered).toHaveLength(1);
  expect(delivered[0]).toContain("Saved 2 of 4");
  expect(delivered[0]).toContain("duplicates: #2");
  expect(delivered[0]).toContain("#3");
  expect(delivered[0]).toContain("Recheck");
  expect(buttons).toContain("review-photo:10103");
  expect(delivered[0]).toContain("13.00 SAR");
});

const unknownShop = "RECEIPT_CURRENCY: NOT_PRINTED\nMERCHANT_LOCATION: UNKNOWN";
const incomplete = (name:string, price:number) => decision({items:[item(name,price,"DEFAULT")]});
const continuePhoto = (name:string, price:number) => decision({continues_receipt:"yes",items:[item(name,price,"DEFAULT")]});

it("groups repeated questions and uses one natural answer for only the specified drafts", async()=>{
  visionResults=[unknownShop+"\nLunch 25","RECEIPT_CURRENCY: SAR\nTrain 50 SAR",unknownShop+"\nCoffee 10"];
  decisions.push(incomplete("Lunch",25),decision({items:[item("Train",50,"SAR")]}),incomplete("Coffee",10));
  for(let i=1;i<=3;i++) await queuePhoto(10200+i,"order"+i,"","receipts");
  await drainPhotos();
  expect(delivered).toHaveLength(1);
  expect(delivered[0]?.match(/Which currency/g)).toHaveLength(1);
  expect(delivered[0]).toContain("#1 (Lunch), #3 (Coffee)");
  expect(appends).toBe(1);
  decisions.push({intent:"answer",answers:[{number:1,quote:"CAD"},{number:3,quote:"JPY"}]});
  await chat(10204,"Lunch was CAD and coffee was JPY");
  await drainPhotos();
  expect(delivered).toHaveLength(2);
  expect(saved.slice(1).map(r=>[r[2],r[4],r[5]])).toEqual([["Train","SAR",50],["Lunch","CAD",25],["Coffee","JPY",10]]);
  expect(visionCalls).toBe(3);
});

it("keeps drafts separate after a numbered answer, unrelated chat, then a native Telegram reply",async()=>{
  visionText=unknownShop;
  decisions.push(incomplete("Lunch",17),incomplete("Train",12));
  await queuePhoto(10301,"morning");
  await queuePhoto(10302,"evening");
  await drainPhotos();
  await chat(10303,"#2 CAD");
  await drainPhotos();
  expect(saved[1]?.slice(4,6)).toEqual(["CAD",12]);
  decisions.push({intent:"unrelated",answers:[]},decision({items:[item("Snack",250,"DEFAULT")]}));
  await chat(10304,"Snack 250");
  expect(saved[2]?.slice(4,6)).toEqual(["RWF",250]);
  const update=request(10305,"SAR");
  const body=await update.json<{message:Record<string,unknown>}>();
  body.message.reply_to_message={message_id:10301};
  await exports.default.fetch(new Request(update.url,{method:"POST",headers:update.headers,body:JSON.stringify(body)}));
  await drainPhotos();
  expect(saved[3]?.slice(4,6)).toEqual(["SAR",17]);
  expect(visionCalls).toBe(2);
});

it("rejects invented or ambiguous answers and lets /cancel drop unanswered drafts",async()=>{
  visionText=unknownShop;
  decisions.push(incomplete("Tea",2),incomplete("Coffee",4));
  await queuePhoto(10401,"morning");
  await queuePhoto(10402,"evening");
  await drainPhotos();
  await chat(10403,"I’m not sure", {intent:"answer",answers:[{number:1,quote:"JPY"}]});
  expect(delivered.at(-1)).toContain("Which photo");
  await chat(10404,"CAD",{intent:"ambiguous",answers:[]});
  expect(appends).toBe(0);
  await chat(10405,"/cancel");
  const remaining=await runInDurableObject(env.LEDGER.getByName("test-sheet"),async(_,state)=>
    (await state.storage.list({prefix:"photo-draft:"})).size);
  expect(remaining).toBe(0);
});

it("keeps separate album IDs apart and preserves a scheduled reminder as the queue drains",async()=>{
  const ledger=env.LEDGER.getByName("test-sheet");
  const previousAlarm = await runInDurableObject(ledger,async(_,state)=>state.storage.getAlarm());
  await queuePhoto(10501,"lunch","","album-1");
  await queuePhoto(10502,"dinner","","album-2");
  await chat(10503,"Track Netflix $10 monthly on January 1",finance({
    kind:"subscribe",name:"Netflix",amount:10,currency:"USD",frequency:"monthly",date:"2099-01-01",wallet:"bank",
  }));
  const alarm=()=>runInDurableObject(ledger,async(_,state)=>state.storage.getAlarm());
  expect(await alarm()).toBeLessThan(Date.now()+5000);
  decisions.push(decision({items:[item("Lunch",10,"SAR")]}),decision({items:[item("Dinner",15,"SAR")]}));
  await drainPhotos();
  expect(appends).toBe(2);
  expect(delivered.slice(-2).map(t=>t.split(" — ")[0])).toEqual(["Saved Lunch","Saved Dinner"]);
  expect(await alarm()).toBe(Math.min(previousAlarm ?? Infinity, Date.parse("2099-01-01T09:00:00+02:00")));
});

it("lets /cancel stop remaining photos, without undoing a completed append or replaying retries",async()=>{
  decisions.push(decision({items:[item("Tea",5,"SAR")]}));
  for(let n=1;n<=3;n++) await queuePhoto(10600+n,"stop-"+n,"","cancel-album");
  const ledger=env.LEDGER.getByName("test-sheet");
  await runInDurableObject(ledger,async(_,state)=>{
    const [key,value]=[...(await state.storage.list<{due:number}>({prefix:"photo-batch:"}))][0]!;
    await state.storage.put(key,{...value,due:0});
  });
  await runDurableObjectAlarm(ledger);
  expect(appends).toBe(1);
  expect(await chat(10604,"/cancel")).toContain("Already saved from this batch: 1");
  await queuePhoto(10602,"stop-2","","cancel-album");
  await drainPhotos();
  expect(appends).toBe(1);
  expect(visionCalls).toBe(1);
});

it("reinterprets an unnecessary grouping question without repeating OCR, and never lets a photo issue an undo",async()=>{
  await queuePhoto(10701,"good-photo");
  await queuePhoto(10702,"untrusted-photo");
  const items=[item("Lunch",30,"SAR")];
  decisions.push(decision({intent:"ask",missing:"none",reply:"Would you like me to save these together?",items}),
    decision({items}),decision({intent:"undo",items:[]}));
  await drainPhotos();
  expect(visionCalls).toBe(2);
  expect(saved[1]?.slice(4,6)).toEqual(["SAR",30]);
  expect(delivered).toHaveLength(1);
  expect(delivered[0]).not.toContain("together");
  expect(delivered[0]).toContain("Saved 1 of 2");
  await chat(10703,"/cancel");
});

it("does not replay an interrupted batch write, even if the alarm is delivered again",async()=>{
  await queuePhoto(10801,"uncertain");
  await queuePhoto(10802,"healthy");
  await runInDurableObject(env.LEDGER.getByName("test-sheet"),async(_,state)=>{
    await state.storage.put("update:10801",{status:"processing",startedAt:Date.now()});
  });
  decisions.push(decision({items:[item("Meal",30,"SAR")]}));
  await drainPhotos();
  expect(appends).toBe(1);
  expect(visionCalls).toBe(1);
  expect(delivered[0]).toContain("Check the sheet for #1");
});

it("retries only the summary after Telegram fails to accept it",async()=>{
  summaryFailures=1;
  await queuePhoto(10901,"first-drink");
  await queuePhoto(10902,"second-drink");
  decisions.push(decision({items:[item("Water",1,"SAR")]}),decision({items:[item("Tea",3,"SAR")]}));
  await drainPhotos();
  expect(delivered).toHaveLength(1);
  expect(delivered[0]).toContain("Saved 2 of 2");
  expect(visionCalls).toBe(2);
  expect(appends).toBe(2);
});

it("retries a temporary image reader outage and reconciles a counted-twice grand total before writing", async () => {
  visionResults = ["TEMPORARY", "RECEIPT_CURRENCY: SAR\nPAID_TOTAL: 40.00\nTea 10\nLunch 30\nTotal 40"];
  const items = [item("Tea",10,"SAR"),item("Lunch",30,"SAR")];
  decisions.push(decision({items:[...items,item("Grand total",40,"SAR")]}),decision({items}));
  await sendPhoto(11001,"count-once");
  expect(visionCalls).toBe(2);
  expect(photoPrompts).toHaveLength(2);
  expect(appends).toBe(1);
  expect(saved.slice(1).map(r=>r[5])).toEqual([10,30]);
  expect(delivered.at(-1)).toContain("40.00 SAR");
});

it("holds a conflicting amount for confirmation, preserves the draft and accepts the actual payment", async () => {
  visionText = "RECEIPT_CURRENCY: SAR\nPAID_TOTAL: 32.50\nLunch 30";
  const mismatch = decision({items:[item("Lunch",30,"SAR")]});
  decisions.push(mismatch,mismatch);
  await sendPhoto(11002,"paid-total");
  expect(appends).toBe(0);
  expect(delivered.at(-1)).toContain("32.50 SAR");
  expect(delivered.at(-1)).toContain("30.00 SAR");
  await chat(11003,"I actually paid 35",continuePhoto("Lunch",35));
  expect(saved[1]?.slice(4,6)).toEqual(["SAR",35]);
  expect(appends).toBe(1);
});

it("keeps standalone drafts across later uploads, ignores an unscoped currency, and skips only the chosen draft",async()=>{
  visionText=unknownShop+"\nMERCHANT_NAME: Market One";
  decisions.push(incomplete("Bread",12));
  await sendPhoto(11101,"first-open");
  expect(await chat(11102,"/pending")).toContain("Market One");
  visionText=unknownShop+"\nMERCHANT_NAME: Cafe Two";
  decisions.push(incomplete("Coffee",8));
  await sendPhoto(11103,"second-open");
  const list=await chat(11104,"/pending");
  expect(list).toContain("#1 · Market One");
  expect(list).toContain("#2 · Cafe Two");
  const [skipOne,skipTwo]=buttons;
  expect(await chat(11105,"CAD")).toContain("Which photo");
  expect(appends).toBe(0);
  expect(await tap(11106,skipTwo!)).toContain("Skipped");
  expect(await tap(11107,skipTwo!)).toContain("no longer open");
  expect(await chat(11108,"/pending")).not.toContain("Cafe Two");
  await chat(11109,"#1 CAD");
  await drainPhotos();
  expect(appends).toBe(1);
  expect(saved[1]?.slice(4,6)).toEqual(["CAD",12]);
  expect(await tap(11110,skipOne!)).toContain("no longer open");
  expect(await chat(11111,"/pending")).toContain("All caught up");
});

it("shows queue progress and can skip a draft from a mixed batch",async()=>{
  visionResults=["RECEIPT_CURRENCY: SAR\nMERCHANT_NAME: Station\nPAID_TOTAL: 25", unknownShop];
  decisions.push(decision({items:[item("Travel",25,"SAR")]}),incomplete("Water",4));
  await queuePhoto(11201,"ticket");
  await queuePhoto(11202,"bottle");
  expect(await chat(11203,"/pending")).toContain("processing 2 receipts");
  await drainPhotos();
  expect(delivered.at(-1)).toContain("Station");
  const [skip]=buttons;
  expect(skip).toBe("drop-photo:11202");
  await tap(11205,skip!);
  expect(appends).toBe(1);
  expect(await chat(11206,"/pending")).toContain("All caught up");
});

it("routes a spoken answer across the intended drafts and keeps the already-validated amounts", async () => {
  visionText=unknownShop;
  decisions.push(incomplete("Breakfast", 16), incomplete("Bus", 3));
  await queuePhoto(11301, "breakfast");
  await queuePhoto(11302, "bus");
  await drainPhotos();
  const update = request(11303);
  const body = await update.json<{message:Record<string,unknown>}>();
  delete body.message.text;
  body.message.voice = {file_id:"voice", mime_type:"audio/ogg"};
  await exports.default.fetch(new Request(update.url,{method:"POST",headers:update.headers,body:JSON.stringify(body)}));
  await drainPhotos();
  expect(saved.slice(1).map(r=>r.slice(4,6))).toEqual([["SAR",16],["SAR",3]]);
  expect(visionCalls).toBe(2);
  expect(delivered).toHaveLength(2);
  expect(delivered[1]).toContain("19.00 SAR");
  const modelCalls = vi.mocked(fetch).mock.calls.filter(([url])=>String(url).includes("api.openai.com/v1/responses"));
  // Two image reads and two decisions. No extra model call for explicit scope or currency.
  expect(modelCalls).toHaveLength(4);
});

it("refuses to undo a non-expense below the last valid row", async () => {
  await chat(11401,"bread 2000");
  saved.push(["personal note"]);
  expect(await chat(11402,"/undo")).toContain("Nothing removed");
  expect(saved).toHaveLength(3);
});

it("does not carry receipt text into unrelated chats or change the validated price on a short code reply", async () => {
  visionText=unknownShop+"\nPAID_TOTAL: 10.25\nprivate-ocr-marker";
  decisions.push(incomplete("Taxi",10.25));
  await sendPhoto(11501,"limited-context");
  await chat(11502,"#1 CAD");
  expect(saved[1]?.slice(4,6)).toEqual(["CAD",10.25]);
  expect(visionCalls).toBe(1);
  const turns=await runInDurableObject(env.LEDGER.getByName("test-sheet"),async(_,state)=>
    state.storage.get<{history:unknown[]}>("conversation:1:1"));
  expect(JSON.stringify(turns?.history)).not.toContain("private-ocr-marker");
  expect(vi.mocked(fetch).mock.calls.filter(([url])=>String(url).includes("api.openai.com/v1/responses"))).toHaveLength(2);
});

it("keeps the model's banter in one Telegram confirmation and writes independent tags to Sheets",async()=>{
  const line = "That croissant deserved its own seat.";
  const croissant = {...item("croissant",4,"SAR"),tags:["pastries","bakery"]};
  const confirmation = await chat(12001,"croissant 4 SAR",decision({items:[croissant],banter:line}));
  expect(delivered).toHaveLength(1);
  expect(confirmation).toContain(line);
  expect(saved[1]![3]).toBe("pastries · bakery");
  expect(JSON.stringify(saved)).not.toContain(line);
  expect(await chat(12002,"/banter off")).toContain("off");
  const result = await chat(12003,"croissant 4 SAR",decision({items:[croissant],banter:"Even the crumbs got a seat."}));
  expect(result).not.toContain("crumbs");
  await chat(12004,"bread for my friend Lee 10 SAR and tea 5 SAR",decision({
    items:[{...item("bread",10,"SAR"),recipient:"Lee"},{...item("tea",5,"SAR"),tags:["drinks"]}],
    people:[{name:"Lee",tags:["friend"]}],
  }));
  expect(saved[3]![3]).toBe("food · person:lee · friend");
  expect(saved[4]![3]).toBe("drinks");
  expect(appends).toBe(3);
});

it("allows a normal budget update but gives a spending warning priority over banter", async () => {
  const purchase = (amount: number, banter: string) => decision({
    items: [{ ...item("lunch", amount, "SAR"), expense_date: todayInKigali(), tags: ["food"] }], banter,
  });
  await chat(12100, "/budget 100 SAR");
  const normal = await chat(12101, "lunch 20 SAR", purchase(20, "A worthy lunch break."));
  expect(normal).toContain("80.00 SAR left");
  expect(normal).toContain("A worthy lunch break.");
  const warning = await chat(12102, "lunch 70 SAR", purchase(70, "A long lunch break."));
  expect(warning).toContain("reached 80%");
  expect(warning).not.toContain("A long lunch break.");
  expect(appends).toBe(2);
});

const promoText = "RECEIPT_CURRENCY: SAR\nPAID_TOTAL: 37.50\nNotebook 25\nNotebook 0 FREE\nPens 12.50";
const promotionalItems = [
  { ...item("Notebook",25,"SAR"), price_status:"paid" },
  { ...item("Notebook",0,"SAR"), price_status:"free" },
  { ...item("Pens",12.5,"SAR"), price_status:"paid" },
];

it("records a fully discounted unit at zero without asking about it or charging twice",async()=>{
  visionText = promoText;
  decisions.push(decision({items:promotionalItems}));
  await sendPhoto(12201,"stationery");
  expect(appends).toBe(1);
  expect(saved.slice(1).map(row=>row[5])).toEqual([25,0,12.5]);
  expect(delivered.at(-1)).toContain("37.50 SAR");
  expect(delivered.at(-1)).not.toContain("?");
  // Both the first read and the retry missed the free line.
  const missingFree = decision({items:[promotionalItems[0],promotionalItems[2]]});
  decisions.push(missingFree, missingFree);
  await sendPhoto(12202,"resized-stationery");
  expect(appends).toBe(1);
  expect(delivered.at(-1)).toContain("previous entry");
});

it("reviews a pending image on request, then saves the approved reading only once",async()=>{
  visionResults = ["RECEIPT_CURRENCY: SAR\nPens illegible",promoText];
  decisions.push(decision({intent:"ask",missing:"amount",items:[],reply:"What was the price?"}));
  await sendPhoto(12301,"pens");
  expect(buttons).toContain("review-photo:12301");
  decisions.push(decision({intent:"chat",receipt_action:"review",reply:"I cannot see images."}),decision({items:promotionalItems}));
  const preview = await chat(12302,"Could you take another look at the photo?");
  expect(visionCalls).toBe(2);
  expect(preview).toContain("37.50 SAR");
  expect(preview).toContain("0.00 SAR");
  expect(appends).toBe(0);
  const save = buttons[0]!;
  expect(save).toMatch(/^approve-photo:/);
  expect(await tap(12303,save)).toContain("Saved 3 expenses");
  expect(appends).toBe(1);
  expect(await tap(12304,save)).toContain("expired");
  expect(appends).toBe(1);
});

it("preserves the pending photo on reader failure and invalidates superseded previews",async()=>{
  visionResults=["RECEIPT_CURRENCY: SAR\nUnclear", "", promoText, promoText];
  decisions.push(decision({intent:"ask",items:[],reply:"How much?"}), decision({items:promotionalItems}),decision({items:promotionalItems}));
  await sendPhoto(12401,"pens");
  expect(await tap(12402,buttons[0]!)).toContain("draft is still open");
  expect(await chat(12403,"/recheck")).toContain("37.50 SAR");
  const earlier = buttons[0]!;
  await chat(12404,"/recheck");
  const latest = buttons[0]!;
  expect(await tap(12405,earlier)).toContain("expired");
  expect(appends).toBe(0);
  expect(await tap(12406,latest)).toContain("Saved 3 expenses");
  expect(appends).toBe(1);
});

it("reviews only the chosen draft in a batch, with separate approval and no effect on the others",async()=>{
  visionResults=[unknownShop, unknownShop, promoText];
  decisions.push(incomplete("Ticket",7),incomplete("Pens",12.5),decision({items:promotionalItems}));
  await queuePhoto(12501,"ticket");
  await queuePhoto(12502,"notebook");
  await drainPhotos();
  await chat(12503,"/recheck #2");
  await drainPhotos();
  expect(visionCalls).toBe(3);
  expect(appends).toBe(0);
  expect(delivered.at(-1)).toContain("37.50 SAR");
  const save=buttons.find(b=>b.startsWith("approve-photo:"))!;
  expect(save).toBeTruthy();
  await tap(12504,save);
  await drainPhotos();
  expect(appends).toBe(1);
  expect(await chat(12505,"/pending")).toContain("Ticket");
  expect(delivered.at(-1)).not.toContain("Pens");
});

describe("receipt match choices", () => {
  const check = () => matchReplies.push({receipt_match:"review",candidate:1});
  const choice = (name:string) => {
    const value = buttons.find(b => b.startsWith("match:" + name + ":"));
    expect(value).toBeTruthy();
    return value!;
  };
  const paid = () => decision({items:[item("Pottery",30,"SAR"),item("Glaze",15,"SAR")]});
  const scan = "MERCHANT_NAME: Lakeside Studio\nRECEIPT_CURRENCY: SAR\nPAID_TOTAL: 45\nINVOICE_NUMBER: LS-222";
  const manual = async () => {
    await chat(13000,"Studio class 45 SAR by card",decision({items:[{...item("Lakeside ceramics",45,"SAR"),payment_method:"card"}]}));
    visionText=scan;
    decisions.push(paid());
    check();
    await sendPhoto(13001,"clay");
    expect(delivered.at(-1)).toContain("Saved #2");
    expect(delivered.at(-1)).toContain("45.00 SAR");
    expect(appends).toBe(1);
  };

  it("links an itemized purchase to one manual expense without changing its financial fields",async()=>{
    await manual();
    const view=choice("view"), attach=choice("attach"), separate=choice("separate");
    const before=structuredClone(saved[1]!);
    expect(await tap(13002,view)).toContain("Lakeside ceramics");
    await tap(13003,attach,2);
    expect(saved[1]).toEqual(before);
    expect(await tap(13004,attach)).toContain("unchanged");
    expect(saved[1]?.[17]).toMatch(/^[a-f0-9]{64}\.[a-f0-9]{64}/);
    expect(saved[1]?.slice(0,17)).toEqual(before.slice(0,17));
    expect(saved[1]?.slice(18,22)).toEqual(before.slice(18,22));
    expect(JSON.stringify(saved)).not.toContain("LS-222");
    expect(saved[1]).toHaveLength(22);
    expect(await tap(13006,separate)).toContain("expired");
    await sendPhoto(13007,"clay");
    expect(visionCalls).toBe(1);
    expect(appends).toBe(1);
    expect(saved).toHaveLength(2);
  });

  it("verifies a successful link even if the write response is lost", async () => {
    await manual();
    loseLinkResponse = true;
    expect(await tap(13020, choice("attach"))).toContain("unchanged");
    expect(loseLinkResponse).toBe(false);
    expect(appends).toBe(1);
    expect(saved[1]![17]).toBeTruthy();
  });

  it("remembers owner-confirmed copies until the original changes", async () => {
    await manual();
    await tap(13030, choice("same"));
    await sendPhoto(13031, "clay");
    expect(delivered.at(-1)).toContain("same purchase as #2");
    expect(visionCalls).toBe(1);
    saved.pop();
    decisions.push(paid());
    await sendPhoto(13032, "clay");
    expect(visionCalls).toBe(2);
    expect(appends).toBe(2);
  });

  it("preserves explicit repeat intent through a clarification and keeps the bills distinct", async () => {
    visionText = scan;
    decisions.push(paid());
    await sendPhoto(13040,"clay");
    visionText = "RECEIPT_CURRENCY: UNCLEAR\nPottery 30\nGlaze 15";
    decisions.push(decision({intent: "ask", items: [], reply: "Which currency?"}));
    await sendPhoto(13041,"clay","save again");
    await chat(13042,"Saudi riyals",decision({continues_receipt:"yes", items:paid().items,
      receipt_evidence:{source:"user_currency",country:"",quote:"Saudi riyals",currency:"SAR",confidence:"high"}}));
    expect(appends).toBe(2);
    expect(matchPrompts).toHaveLength(0);
    expect(saved[1]![17]).not.toEqual(saved[3]![17]);
    visionText = scan;
    decisions.push(decision({items:[item("Ceramics lesson",45,"SAR")]}));
    await sendPhoto(13043,"another");
    expect(JSON.parse(matchPrompts[0]!).candidates.map((c: {total:number}) => c.total)).toEqual([45,45]);
  });

  it("saves the approved purchase exactly once without another interpretation",async()=>{
    await manual();
    const separate=choice("separate");
    await Promise.all([tap(13101,separate),tap(13102,separate)]);
    expect(appends).toBe(2);
    expect(visionCalls).toBe(1);
    expect(saved.slice(1).map(r=>r[5])).toEqual([45,30,15]);
    expect(saved[2]![17]).toEqual(saved[3]![17]);
    expect(saved[1]![17]).toBe("");
    expect(await chat(13103,"/pending")).toContain("All caught up");
  });

  it("keeps the old expense when the owner says it is the same and ignores old buttons",async()=>{
    await manual();
    const same=choice("same"), separate=choice("separate");
    const before=structuredClone(saved);
    expect(await tap(13201,same)).toContain("Kept entry #2");
    expect(await tap(13202,separate)).toContain("expired");
    expect(saved).toEqual(before);
    expect(await chat(13203,"/pending")).toContain("All caught up");
  });

  it.each(["edited","deleted","cancelled","expired"])("rejects a %s choice", async reason=>{
    await manual();
    const attach=choice("attach");
    if (reason==="edited") saved[1]![2]="replacement row";
    if (reason==="deleted") saved.pop();
    if (reason==="cancelled") await chat(13301,"/cancel");
    if (reason==="expired") await runInDurableObject(env.LEDGER.getByName("test-sheet"), async (_,state)=>{
      const [key,value]=[...(await state.storage.list<{expiresAt:number}>({prefix:"receipt-match:"}))][0]!;
      await state.storage.put(key,{...value,expiresAt:0});
    });
    const before=structuredClone(saved);
    expect(await tap(13302,attach)).toContain("expired");
    expect(saved).toEqual(before);
    expect(appends).toBe(1);
  });

  it("compares a rescan against an entire prior receipt and offers the original",async()=>{
    visionText=scan;
    decisions.push(paid(),decision({items:[item("Ceramics class",45,"SAR")]}));
    await sendPhoto(13401,"original");
    check();
    await sendPhoto(13402,"compressed");
    expect(appends).toBe(1);
    expect(matchPrompts[0]).toContain('"invoice":"same"');
    expect(matchPrompts[0]).toContain('"total":45');
    expect(matchPrompts[0]).toContain('"itemCount":2');
    expect(matchPrompts[0]).not.toMatch(/LS-222|telegram.org|https:|file_id|Original message|test-sheet/);
    expect(buttons.some(b=>b.startsWith("match:attach:"))).toBe(false);
    const view=choice("view");
    expect(await tap(13403,view)).toContain("Glaze");
    expect(appends).toBe(1);
  });

  it("lets the model distinguish otherwise identical purchases with different invoice numbers",async()=>{
    visionText=scan;
    decisions.push(paid(),paid());
    await sendPhoto(13501,"first");
    visionText=scan.replace("LS-222","LS-223");
    await sendPhoto(13502,"second");
    expect(matchPrompts).toHaveLength(1);
    expect(matchPrompts[0]).toContain('"invoice":"different"');
    expect(appends).toBe(2);
  });

  it("holds strong coincidences for review on a matcher outage or a fabricated index",async()=>{
    await chat(13601,"Class 45 SAR",decision({items:[item("Art lesson",45,"SAR")]}));
    visionText=scan;
    for (const [i,result] of ["offline",{receipt_match:"review",candidate:999}].entries()) {
      matchReplies.push(result);
      decisions.push(paid());
      await sendPhoto(13602+i,"trial"+i);
      expect(delivered.at(-1)).toContain("Possible duplicate");
      expect(appends).toBe(1);
    }
  });

  it("shows a single batch summary with separate decisions for matches and clean receipts",async()=>{
    await chat(13701,"Class 45 SAR",decision({items:[item("Class",45,"SAR")]}));
    delivered=[];
    visionResults=[scan,"MERCHANT_NAME: Market\nRECEIPT_CURRENCY: SAR\nPAID_TOTAL: 7"];
    decisions.push(paid(),decision({items:[item("Apple",7,"SAR")]}));
    check();
    await queuePhoto(13702,"batch-clay");
    await queuePhoto(13703,"batch-apple");
    await drainPhotos();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("Saved 1 of 2");
    expect(delivered[0]).toContain("Possible duplicates");
    expect(appends).toBe(2);
    expect(await chat(13704,"/pending")).toContain("Lakeside Studio");
    expect(await tap(13705,choice("choose"))).toContain("Saved #2");
    await tap(13706,choice("same"));
    expect(await chat(13707,"/pending")).toContain("All caught up");
    expect(appends).toBe(2);
  });
});

describe("shared answers and multi-photo bills",()=>{
  const pair=async()=>{
    visionText=unknownShop;
    decisions.push(incomplete("Ticket",17),incomplete("Breakfast",8));
    await queuePhoto(14001,"ticket");
    await queuePhoto(14002,"meal");
    await drainPhotos();
  };
  const aligned=(paid=25)=>"PAIR_STATUS: OVERLAP\nPAYMENT_LINE: Card "+paid+"\nPAID_TOTAL: "+paid+"\nPaper 12\nPens 5\nInk 8";
  const sections=async (paid=25, joint=aligned(paid))=>{
    jointResponses.push(joint);
    visionResults=[
      "RECEIPT_SECTION: PARTIAL\nRECEIPT_CURRENCY: UNCLEAR\nPaper 12\nPens 5",
      "RECEIPT_SECTION: PARTIAL\nRECEIPT_CURRENCY: UNCLEAR\nPens 5\nInk 8\nPAID_TOTAL: "+paid
    ];
    // Individual fragments do not go through the complete-purchase parser.
    await queuePhoto(14101,"part-a","","long");
    await queuePhoto(14102,"part-b","","long");
    await drainPhotos();
    expect(appends).toBe(0);
  };
  const whole=()=>decision({items:[item("Paper",12),item("Pens",5),item("Ink",8)]});

  it.each(["All of it are in CAD","both are in CAD","CAD for all","ALL CAD"])("uses one shared currency for separate drafts: %s",async text=>{
    await pair();
    await chat(14003,text);
    await drainPhotos();
    expect(saved.slice(1).map(r=>r.slice(4,6))).toEqual([["CAD",17],["CAD",8]]);
    expect(visionCalls).toBe(2);
    expect(delivered).toHaveLength(2);
  });
  it.each(["BOTH","1","#2"])("remembers a currency when the next message is %s",async scope=>{
    await pair();
    expect(await chat(14003,"JPY")).toContain("Which photo");
    const all=buttons.find(b=>b.endsWith(":all"))!;
    expect(all).toBeTruthy();
    expect(appends).toBe(0);
    await chat(14004,scope);
    await drainPhotos();
    expect(saved.slice(1).map(r=>r[5])).toEqual(scope==="1"?[17]:scope==="#2"?[8]:[17,8]);
    expect(saved[1]![4]).toBe("JPY");
    expect(await tap(14005,all)).toContain("out of date");
  });
  it("understands a selection before a currency without interpreting ALL as money",async()=>{
    await pair();
    expect(await chat(14006,"ALL")).toContain("Which currency");
    expect(appends).toBe(0);
    await chat(14007,"SAR");
    await drainPhotos();
    expect(saved.slice(1).map(r=>r[4])).toEqual(["SAR","SAR"]);
  });
  it("does not apply an old choice to different pending photos",async()=>{
    await pair();
    await chat(14003,"JPY");
    const old=buttons[0]!;
    await chat(14004,"/cancel");
    visionText=unknownShop;
    decisions.push(incomplete("Taxi",8),incomplete("Drinks",2));
    await queuePhoto(14005,"taxi");
    await queuePhoto(14006,"drinks");
    await drainPhotos();
    expect(await tap(14007,old)).toContain("out of date");
    expect(appends).toBe(0);
  });
  it("reviews overlapping parts once, checks the paid total and protects both files against repeats",async()=>{
    await sections();
    expect(delivered.at(-1)).toContain("one receipt");
    expect(await chat(14103,"all of them in SAR",whole())).toContain("One receipt · 25.00 SAR");
    expect(pairReads).toEqual([["part-a.jpg","part-b.jpg"]]);
    expect(photoPrompts.at(-1)![0]!.content).toContain("Match overlapping rows");
    expect(photoPrompts.at(-1)![1]!.content).toMatch(/Paper 12[\s\S]*Ink 8/);
    expect(appends).toBe(0);
    const save=buttons[0]!;
    await tap(14105,save);
    await drainPhotos();
    expect(saved.slice(1).map(r=>r.slice(4,6))).toEqual([["SAR",12],["SAR",5],["SAR",8]]);
    expect(new Set(saved.slice(1).map(r=>r[17])).size).toBe(1);
    await sendPhoto(14107,"part-a");
    await sendPhoto(14108,"part-b");
    await tap(14109,save);
    await drainPhotos();
    expect(appends).toBe(1);
    expect(visionCalls).toBe(0);
    expect(pairReads).toHaveLength(1);
    expect(await chat(14110,"/pending")).toContain("All caught up");
  });
  it("lets the owner combine pre-existing drafts explicitly with a currency",async()=>{
    await sections();
    await runInDurableObject(env.LEDGER.getByName("test-sheet"),async(_,state)=>{
      for (const [key,d] of await state.storage.list<{pending:{receiptDetails:{partial?:boolean}}}>({prefix:"photo-draft:"})) {
        await state.storage.delete("photo-currency-choice");
        delete d.pending.receiptDetails.partial;
        await state.storage.put(key,d);
      }
    });
    jointResponses.push(aligned());
    expect(await chat(14201,"/combine CAD",whole())).toContain("25.00 CAD");
    expect(appends).toBe(0);
    expect(buttons[0]).toMatch(/^approve-photo:/);
  });
  it("holds cropped items even when a currency was printed",async()=>{
    visionText="RECEIPT_CURRENCY: CAD\nRECEIPT_SECTION: PARTIAL";
    // No single-purchase model calls should be needed for cropped parts.
    await queuePhoto(14301,"crop");
    await queuePhoto(14302,"crop-2");
    await drainPhotos();
    expect(appends).toBe(0);
    expect(delivered.at(-1)).toContain("/combine");
  });
  it("keeps both originals if two extractions cannot be reconciled to the payment",async()=>{
    await sections(31);
    decisions.push(whole(),whole());
    expect(await chat(14401,"/combine SAR")).toContain("couldn’t verify");
    const pending=await chat(14402,"/pending");
    expect(pending).toContain("#1");
    expect(pending).toContain("#2");
    expect(appends).toBe(0);
  });
  it("checks the original photos if neither open draft contains the printed total",async()=>{
    await pair();
    jointResponses.push(aligned());
    expect(await chat(14501,"/combine")).toContain("Which currency");
    expect(await chat(14502,"CAD",whole())).toContain("One receipt · 25.00 CAD");
    expect(visionCalls).toBe(2);
    expect(pairReads).toEqual([["ticket.jpg","meal.jpg"]]);
    expect(appends).toBe(0);
  });
  it("understands a shared answer in another language during a combined review",async()=>{
    await sections();
    const user = "Les deux en CAD";
    scopeReplies.push({pair_reply:"currency",quote:"CAD",currency:"CAD"});
    expect(await chat(14503,user,whole())).toContain("One receipt · 25.00 CAD");
    expect(appends).toBe(0);
  });
  it("aligns reversed photos despite conflicting crop totals and IDs, keeping genuine repeated rows",async()=>{
    visionResults=[
      "RECEIPT_SECTION: PARTIAL\nINVOICE_NUMBER: footerRef\nTape 3\nTape 3\nInk 7\nPAID_TOTAL: 25",
      "RECEIPT_SECTION: PARTIAL\nINVOICE_NUMBER: headerRef\nPaper 12\nTape 3\nTape 3\nPAID_TOTAL: 18",
    ];
    jointResponses.push("PAIR_STATUS: OVERLAP\nINVOICE_NUMBER: actualRef\nPAYMENT_LINE: Card 25,00\nPAID_TOTAL: 25\nPaper 12\nTape 3\nTape 3\nInk 7");
    // Independent uploads simulate older drafts that already contain two OCR results.
    await queuePhoto(14601,"lower");
    await queuePhoto(14602,"upper");
    await drainPhotos();
    expect(delivered.at(-1)).toContain("one final payment of 25");
    expect(await tap(14603,buttons.find(b=>b.startsWith("pair-photos:"))!)).toContain("Which currency");
    const purchase=decision({items:[item("Paper",12),item("Tape",3),item("Tape",3),item("Ink",7)]});
    scopeReplies.push({pair_reply:"currency",quote:"CAD",currency:"CAD"});
    expect(await chat(14604,"It's CAD for the two of them",purchase)).toContain("One receipt · 25.00 CAD");
    const prompt=photoPrompts.at(-1)![1]!.content;
    expect(prompt).not.toMatch(/footerRef|headerRef|actualRef|PAID_TOTAL: 18/);
    expect(prompt.match(/Tape 3/g)).toHaveLength(2);
    scopeReplies.push({pair_reply:"same_pair",quote:"",currency:""});
    expect(await chat(14605,"I meant both of those")).toContain("One receipt · 25.00 CAD");
    expect(pairReads).toEqual([["lower.jpg","upper.jpg"]]);
    expect(appends).toBe(0);
    await tap(14606,buttons.find(b=>b.startsWith("approve-photo:"))!);
    await drainPhotos();
    expect(appends).toBe(1);
    expect(saved.slice(1).map(r=>r[5])).toEqual([12,3,3,7]);
  });
  it.each(["SEPARATE","UNSURE"])("keeps both drafts when the joint reader reports %s",async status=>{
    const reading="PAIR_STATUS: "+status+"\nPAID_TOTAL: 25\nPAYMENT_LINE: Paid 25";
    await sections(25,reading);
    jointResponses.push(reading);
    expect(await chat(14701,"/combine CAD")).toContain("Nothing saved");
    expect(buttons.some(b=>b.startsWith("approve-photo:"))).toBe(false);
    const pending=await chat(14702,"/pending");
    expect(pending).toContain("#1");
    expect(pending).toContain("#2");
    expect(appends).toBe(0);
  });
  it("keeps a shared currency through a failed read and a conversational retry",async()=>{
    await sections(25,"");
    await chat(14801,"/combine");
    expect(await chat(14802,"CAD")).toContain("kept both photos and CAD");
    jointResponses.push(aligned());
    scopeReplies.push({pair_reply:"same_pair",quote:"",currency:""});
    expect(await chat(14803,"I meant both pictures",whole())).toContain("One receipt · 25.00 CAD");
    expect(appends).toBe(0);
  });
  it.each(["UNKNOWN","Paid 0.25","Card 15.00"])("requires only the total if the payment line is %s",async line=>{
    await sections(25,aligned().replace("Card 25",line));
    expect(await chat(14901,"CAD")).toContain("final amount paid");
    expect(await chat(14903,"/pending")).toContain("final amount paid");
    expect(await chat(14902,"25",whole())).toContain("One receipt · 25.00 CAD");
    expect(pairReads).toHaveLength(1);
    expect(appends).toBe(0);
  });
  it("uses quoted local merchant evidence across photos and still requires approval",async()=>{
    decisions.push(whole());
    await sections(25, aligned()+"\nRECEIPT_CURRENCY: NOT_PRINTED\nMERCHANT_LOCATION: Ottawa, Canada\nMERCHANT_COUNTRY: CA\nCOUNTRY_EVIDENCE: Canada");
    expect(delivered.at(-1)).toContain("25.00 CAD");
    expect(delivered.at(-1)).not.toContain("Which currency");
    expect(delivered.at(-1)).toContain("One receipt · 25.00 CAD");
    expect(buttons[0]).toMatch(/^approve-photo:/);
    expect(visionCalls).toBe(0);
    expect(appends).toBe(0);
  });
  it("rejects unsupported location guesses and keeps the pair selected when a reply is ambiguous",async()=>{
    await sections(25, aligned()+"\nRECEIPT_CURRENCY: NOT_PRINTED\nMERCHANT_LOCATION: UNKNOWN\nMERCHANT_COUNTRY: CA\nCOUNTRY_EVIDENCE: Canada");
    expect(delivered.at(-1)).toContain("Which currency");
    expect(await chat(14906,"those ones",{intent:"ambiguous",answers:[]})).toContain("one currency code for both");
    expect(await chat(14907,"CAD",whole())).toContain("One receipt · 25.00 CAD");
    expect(appends).toBe(0);
  });
  it("rechecks the originals on retry instead of replaying a bad cached total",async()=>{
    await sections(31);
    decisions.push(whole(),whole());
    expect(await chat(14908,"CAD")).toContain("couldn’t verify");
    jointResponses.push(aligned());
    decisions.push(whole());
    expect(await tap(14909,buttons.find(b=>b.endsWith(":join"))!)).toContain("One receipt · 25.00 CAD");
    expect(pairReads).toHaveLength(2);
    expect(appends).toBe(0);
  });
  it("previews a clear album before a complete-looking footer can post, even if summary delivery retries",async()=>{
    summaryFailures=1;
    visionResults=["RECEIPT_CURRENCY: CAD\nPAID_TOTAL: 25\nComplete purchase 25","RECEIPT_CURRENCY: CAD\nPaper 12"];
    jointResponses.push(aligned()+"\nRECEIPT_CURRENCY: CAD");
    decisions.push(whole());
    await queuePhoto(16101,"footer","","purchase");
    await queuePhoto(16102,"header","","purchase");
    await drainPhotos();
    expect(visionCalls).toBe(0);
    expect(pairReads).toEqual([["footer.jpg","header.jpg"]]);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("One receipt · 25.00 CAD");
    expect(delivered[0]).not.toMatch(/combine|which photo/i);
    expect(buttons[0]).toMatch(/^approve-photo:/);
    expect(appends).toBe(0);
    const approve=buttons[0]!;
    await tap(16103,approve);
    await drainPhotos();
    await tap(16104,approve);
    await drainPhotos();
    expect(appends).toBe(1);
    expect(saved.slice(1).map(r=>r[5])).toEqual([12,5,8]);
    await queuePhoto(16105,"header","","again");
    await queuePhoto(16106,"footer","","again");
    await drainPhotos();
    expect(pairReads).toHaveLength(1);
    expect(appends).toBe(1);
  });
  it("asks only for the payment if an album caption supplies the currency",async()=>{
    jointResponses.push(aligned().replace("Card 25","UNKNOWN"));
    await queuePhoto(16201,"lower","CAD","cropped");
    await queuePhoto(16202,"upper","","cropped");
    await drainPhotos();
    expect(delivered.at(-1)).toContain("final amount paid in CAD");
    expect(await chat(16203,"25",whole())).toContain("One receipt · 25.00 CAD");
    expect(pairReads).toHaveLength(1);
    expect(visionCalls).toBe(0);
    expect(appends).toBe(0);
  });
  it("still handles two clearly independent purchases separately in one album",async()=>{
    jointResponses.push("PAIR_STATUS: SEPARATE");
    visionResults=["RECEIPT_CURRENCY: CAD\nPAID_TOTAL: 12\nPaper 12","RECEIPT_CURRENCY: CAD\nPAID_TOTAL: 5\nPens 5"];
    decisions.push(decision({items:[item("Paper",12,"CAD")]}),decision({items:[item("Pens",5,"CAD")]}));
    await queuePhoto(16301,"stationery","","separate");
    await queuePhoto(16302,"office","","separate");
    await drainPhotos();
    expect(appends).toBe(2);
    expect(visionCalls).toBe(2);
    expect(pairReads).toHaveLength(1);
    expect(saved.slice(1).map(r=>r[5])).toEqual([12,5]);
  });
  it.each(["","PAIR_STATUS: UNSURE"])("keeps both files if comparison fails or is inconclusive (%s)",async response=>{
    await sections(25,response);
    expect(delivered.at(-1)).toContain("Nothing saved");
    expect(visionCalls).toBe(0);
    expect(buttons.find(b=>b.startsWith("approve-photo:"))).toBeUndefined();
    const retry=buttons.find(b=>b.startsWith("pair-photos:"))!;
    jointResponses.push(aligned()+"\nRECEIPT_CURRENCY: CAD");
    decisions.push(whole());
    expect(await tap(16403,retry)).toContain("One receipt · 25.00 CAD");
    expect(appends).toBe(0);
  });
  it("recognizes a previously opened half when a new album adds the other section",async()=>{
    visionResults=["RECEIPT_SECTION: PARTIAL\nPaper 12\nPens 5"];
    decisions.push(incomplete("Paper",12));
    await sendPhoto(16501,"older");
    expect(appends).toBe(0);
    jointResponses.push(aligned()+"\nRECEIPT_CURRENCY: CAD");
    decisions.push(whole());
    await queuePhoto(16502,"new-end","","complete");
    await queuePhoto(16503,"older","","complete");
    await drainPhotos();
    expect(delivered.at(-1)).toContain("One receipt · 25.00 CAD");
    expect(pairReads).toEqual([["older.jpg","new-end.jpg"]]);
    expect(visionCalls).toBe(1);
    await tap(16504,buttons[0]!);
    await drainPhotos();
    expect(appends).toBe(1);
    expect(await chat(16505,"/pending")).toContain("All caught up");
  });
  it("applies a currency reply to either half of an already matched album",async()=>{
    await sections();
    const update=request(16601,"CAD");
    const body=await update.json<{message:Record<string,unknown>}>();
    body.message.reply_to_message={message_id:14102};
    decisions.push(whole());
    await exports.default.fetch(new Request(update.url,{method:"POST", headers:update.headers, body:JSON.stringify(body)}));
    expect(delivered.at(-1)).toContain("One receipt · 25.00 CAD");
    expect(pairReads).toHaveLength(1);
    expect(appends).toBe(0);
  });
  it("applies a button selection only once",async()=>{
    await pair();
    await chat(14511,"CAD");
    const both=buttons.find(b=>b.endsWith(":all"))!;
    await tap(14512,both);
    await drainPhotos();
    expect(appends).toBe(2);
    expect(await tap(14513,both)).toContain("out of date");
    expect(appends).toBe(2);
  });
});

describe("photo recovery", () => {
  const first = "RECEIPT_SECTION: PARTIAL\nRECEIPT_CURRENCY: UNCLEAR\nPaint 12\nTape 3";
  const last = "RECEIPT_SECTION: PARTIAL\nRECEIPT_CURRENCY: UNCLEAR\nTape 3\nBrushes 5\nPAID_TOTAL: 20";
  const result = () => decision({items:[item("Paint",12),item("Tape",3),item("Brushes",5)]});
  const button = (prefix:string) => {
    const found=buttons.find(b=>b.startsWith(prefix));
    expect(found).toBeTruthy();
    return found!;
  };
  const combinedRead="PAIR_STATUS: OVERLAP\nPAYMENT_LINE: Card 20\nPAID_TOTAL: 20\nPaint 12\nTape 3\nBrushes 5";
  const album = async (start:number,a:string,b:string,grouped=true) => {
    jointResponses.push(combinedRead);
    const group=grouped ? "pair-"+start : undefined;
    await queuePhoto(start,a,"",group);
    await queuePhoto(start+1,b,"",group);
    await drainPhotos();
  };
  const drafts = async () => runInDurableObject(env.LEDGER.getByName("test-sheet"),async(_,state)=>
    [...(await state.storage.list<{number:number}>({prefix:"photo-draft:"})).values()].map(d=>d.number).sort());

  it("reuses open photos in reversed order without fresh OCR, extra drafts or charges",async()=>{
    visionResults=[first,last];
    await album(15001,"top","bottom",false);
    expect(photoPrompts).toHaveLength(0);
    visionResults=["",""];
    await album(15003,"bottom","top");
    expect(delivered.at(-1)).toContain("Already open");
    expect(delivered.at(-1)).not.toMatch(/#3|#4|resend/i);
    expect(visionCalls).toBe(2);
    expect(await drafts()).toEqual([1,2]);
    expect(await tap(15005,button("pair-photos:"))).toContain("Which currency");
    expect(await chat(15006,"CAD",result())).toContain("20.00 CAD");
    expect(pairReads).toEqual([["top.jpg","bottom.jpg"]]);
    expect(appends).toBe(0);
    const approve=button("approve-photo:");
    await album(15007,"top","bottom");
    expect(buttons.filter(b=>b.startsWith("approve-photo:"))).toEqual([approve]);
    expect(visionCalls).toBe(2);
    await tap(15009,approve);
    await drainPhotos();
    expect(appends).toBe(1);
    expect(await drafts()).toHaveLength(0);
  });

  it("recovers both failed reads using the original Telegram files",async()=>{
    visionResults=["",""];
    await album(15101,"foot","head",false);
    expect(delivered.at(-1)).toContain("Photos kept");
    expect(delivered.at(-1)).not.toContain("Please resend");
    expect(await drafts()).toEqual([1,2]);
    expect(await chat(15103,"/combine CAD",result())).toContain("20.00 CAD");
    expect(visionCalls).toBe(2);
    expect(pairReads).toEqual([["foot.jpg","head.jpg"]]);
    expect(appends).toBe(0);
    await tap(15104,button("approve-photo:"));
    await drainPhotos();
    expect(appends).toBe(1);
    expect(saved.slice(1).map(r=>r[5])).toEqual([12,3,5]);
  });

  it("checks both photos even when just one was missing and the other has a total",async()=>{
    visionResults=["",last];
    await album(15201,"missing","end",false);
    expect(await chat(15203,"/combine CAD",result())).toContain("20.00 CAD");
    expect(visionCalls).toBe(2);
    expect(pairReads).toEqual([["missing.jpg","end.jpg"]]);
    expect(photoPrompts.at(-1)![1]!.content).toContain("Paint 12");
    expect(appends).toBe(0);
  });

  it("holds unsuccessful interpretations for explicit rechecks and approval",async()=>{
    visionResults=[unknownShop,unknownShop,"RECEIPT_CURRENCY: CAD\nPAID_TOTAL: 12\nPaint 12"];
    decisions.push(decision({intent:"chat",items:[],reply:"unclear"}),incomplete("Trip",9));
    await album(15301,"paint","trip",false);
    expect(delivered.at(-1)).toContain("couldn’t verify");
    expect(await drafts()).toEqual([1,2]);
    decisions.push(decision({items:[item("Paint",12,"CAD")]}));
    await tap(15303,button("review-photo:15301"));
    await drainPhotos();
    expect(appends).toBe(0);
    await tap(15304,button("approve-photo:"));
    await drainPhotos();
    expect(appends).toBe(1);
    expect(await drafts()).toEqual([2]);
  });

  it("refreshes nearly expired open photos when the owner resends them",async()=>{
    visionResults=[first,last];
    await album(15321,"upper","lower");
    const now=Date.now();
    await runInDurableObject(env.LEDGER.getByName("test-sheet"),async(_,state)=>{
      for (const [key,d] of await state.storage.list<{pending:{expiresAt:number}}>({prefix:"photo-draft:"})) {
        d.pending.expiresAt=now+45_000;
        await state.storage.put(key,d);
      }
    });
    await album(15323,"lower","upper");
    await runInDurableObject(env.LEDGER.getByName("test-sheet"),async(_,state)=>{
      const items=await state.storage.list<{pending:{expiresAt:number}}>({prefix:"photo-draft:"});
      expect(items.size).toBe(2);
      for(const draft of items.values()) expect(draft.pending.expiresAt).toBeGreaterThan(now+5*60_000);
    });
    expect(await chat(15325,"CAD",result())).toContain("20.00 CAD");
    expect(appends).toBe(0);
  });

  it("limits a shared answer to the two photos selected from a larger queue",async()=>{
    visionResults=[first,last,first,last];
    await album(15331,"one","two");
    await album(15333,"three","four");
    expect(await chat(15335,"/combine #3 #4")).toContain("Which currency");
    expect(await chat(15336,"both CAD",result())).toContain("20.00 CAD");
    expect(await drafts()).toEqual([1,2,3]);
    expect(appends).toBe(0);
  });

  it("combines only selected drafts and refuses stale shortcuts",async()=>{
    visionResults=[first,last,first,last];
    await album(15401,"one","two");
    const pair=button("pair-photos:");
    await album(15403,"three","four");
    expect(await chat(15405,"/combine CAD")).toContain("Choose two");
    jointResponses.push(combinedRead);
    expect(await chat(15406,"/combine #1 #2 CAD",result())).toContain("20.00 CAD");
    expect(await drafts()).toEqual([1,3,4]);
    expect(await tap(15407,pair)).toContain("no longer open");
    expect(await drafts()).toEqual([1,3,4]);
    expect(appends).toBe(0);
  });
});

describe("Google Sheets failures in Telegram", () => {
  const capture = () => vi.spyOn(console, "error").mockImplementation(() => {});
  afterEach(() => vi.restoreAllMocks());

  function failSheets(fail: (url: string) => Response | undefined) {
    const normal = fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://sheets.googleapis.com/")) {
        const response = fail(url);
        if (response) return response;
      }
      return normal(url, init);
    }));
  }

  it("names the failed read, logs a safe reason and recovers without a reset", async () => {
    const log = capture();
    let unavailable = true;
    failSheets(() => unavailable ? Response.json({error:{message:"private email and receipt"}}, {status:403}) : undefined);
    const reply = await chat(18100, "did i save any groceries recently?");
    expect(reply).toContain("Google Sheets denied access");
    expect(reply).toContain("No expense was changed");
    expect(log).toHaveBeenCalledWith("message processing failed", expect.objectContaining({
      operation:"sheets", method:"GET", stage:"before write", status:403, reason:"access",
    }));
    expect(JSON.stringify([log.mock.calls, reply])).not.toMatch(/private email|test-sheet|test-token|googleapis/);
    unavailable = false;
    expect(await chat(18101, "How much did I spend on food?")).toContain("couldn't find any saved expenses");
    expect(appends).toBe(0);
  });

  it("reports sign-in errors before trying to read the sheet", async () => {
    const log = capture();
    await env.KV.delete("google:access_token");
    expect(await chat(18102, "/month")).toContain("sign in to Google Sheets");
    expect(log).toHaveBeenCalledWith("message processing failed", expect.objectContaining({
      operation:"sheets", method:"auth", reason:"credentials", stage:"before write",
    }));
    expect(appends).toBe(0);
  });

  it("warns before a repeat when a write cannot be confirmed", async () => {
    const log = capture();
    let attempts = 0;
    failSheets(url => {
      if (!url.includes(":batchUpdate")) return undefined;
      attempts++;
      throw new TypeError("private Google URL");
    });
    const reply = await chat(18103, "bread 2000");
    expect(reply).toContain("Google Sheets");
    expect(reply).toContain("Check the sheet before trying again");
    expect(reply).not.toContain("No expense was changed");
    expect(log).toHaveBeenCalledWith("message processing failed", expect.objectContaining({
      operation:"sheets", method:"POST", reason:"connection", stage:"after mutation began",
    }));
    expect(JSON.stringify([log.mock.calls, reply])).not.toContain("private Google URL");
    expect(attempts).toBe(1);
  });

  it.each([true, false])("keeps photos for review if Sheets is unavailable (album=%s)", async album => {
    const log = capture();
    failSheets(() => new Response("private error", {status:404}));
    await queuePhoto(18104, "top", "", album ? "paired" : undefined);
    await queuePhoto(18105, "bottom", "", album ? "paired" : undefined);
    await drainPhotos();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("Google Sheets");
    expect(delivered[0]).toContain("for review");
    expect(log).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      operation:"sheets", method:"GET", reason:"missing", status:404,
    }));
    expect(appends).toBe(0);
    expect(visionCalls).toBe(0);
    expect(pairReads).toHaveLength(0);
  });
});

async function replyTo(id: number, target: number, text: string, model?: unknown) {
  const update = request(id, text);
  const body = await update.json<{ message: Record<string, unknown> }>();
  body.message.reply_to_message = { message_id: target };
  if (model) decisions.push(model);
  await exports.default.fetch(new Request(update.url, {
    method: "POST", headers: update.headers, body: JSON.stringify(body),
  }));
  return delivered.at(-1);
}

describe("Telegram replies bound to the original purchase", () => {
  const correction = (target_row: number) => decision({
    intent: "edit", target_row, items: [], edit: { ...decision().edit, amount: 18 },
  });

  it("answers about the quoted purchase and corrects only that purchase, even after a re-sort", async () => {
    await chat(20001, "tea 12 SAR", decision({ items: [item("Tea", 12, "SAR")] }));
    await chat(20002, "cab 30 SAR", decision({ items: [item("Cab", 30, "SAR")] }));
    const lookup = await replyTo(20003, 700001, "how much was this?", decision({
      intent: "query", items: [], query: { ...decision().query, window: "replied", view: "lookup" },
    }));
    expect(lookup).toContain("Tea");
    expect(lookup).not.toContain("Cab");
    // A wrong model target should never fall through to the newest expense.
    await replyTo(20004, 700001, "actually 18", correction(3));
    expect(saved.slice(1).map(r => r[5])).toEqual([12, 30]);
    saved = [saved[0]!, saved[2]!, saved[1]!];
    await replyTo(20005, 20001, "was 18 actually", correction(3));
    expect(saved.slice(1).map(r => [r[2], r[5]])).toEqual([["Cab", 30], ["Tea", 18]]);
    expect(appends).toBe(2);
  });

  it("refuses to undo or edit a replacement row through a stale or unrecognized reply", async () => {
    await chat(20101, "bread 2000");
    await chat(20102, "/undo");
    await chat(20103, "taxi 500");
    expect(await replyTo(20104, 700001, "change to 18")).toContain("removed");
    expect(await replyTo(20105, 700001, "/undo")).toContain("Nothing removed");
    expect(await replyTo(20106, 123, "/undo")).toContain("Nothing removed");
    await replyTo(20107, 123, "change to 18", correction(2));
    expect(saved.slice(1).map(r => [r[2], r[5]])).toEqual([["taxi", 500]]);
  });

  it("scopes a reply to the quoted photo in a batch without needing stored images", async () => {
    decisions.push(decision({items:[item("Tea", 10,"SAR")]}), decision({items:[item("Bread", 5,"SAR")]}));
    await queuePhoto(20201, "tea-bill");
    await queuePhoto(20202, "bread-bill");
    await drainPhotos();
    const answer = await replyTo(20203, 20201, "how much was this?", decision({
      intent: "query", items: [], query: { ...decision().query, window: "replied", view: "lookup" },
    }));
    expect(answer).toContain("Tea");
    expect(answer).not.toContain("Bread");
    expect(appends).toBe(2);
  });
});

it("keeps a caption asking for information read-only until its specific preview is approved", async () => {
  visionText = "RECEIPT_CURRENCY: SAR\nPAID_TOTAL: 24\nFruit 24";
  decisions.push(decision({ items: [item("Fruit", 24, "SAR")] }));
  await sendPhoto(20301, "fresh", "How much is this?");
  expect(delivered.at(-1)).toContain("24.00 SAR");
  const approval = buttons.find(b => b.startsWith("approve-photo:"))!;
  expect(approval).toBeTruthy();
  expect(appends).toBe(0);
  await tap(20302, approval);
  await tap(20303, approval);
  expect(appends).toBe(1);
});

it("rechecks a lost free line and shows a preview if it is still missing", async () => {
  visionText = promoText;
  const partial = decision({items:[promotionalItems[0],promotionalItems[2]]});
  decisions.push(partial, partial);
  await sendPhoto(20401, "notebooks");
  expect(delivered.at(-1)).toContain("free item");
  expect(delivered.at(-1)).toContain("37.50 SAR");
  expect(appends).toBe(0);
  expect(photoPrompts).toHaveLength(2);
});

it("keeps a cropped fragment out of an answer to the only currency question", async () => {
  visionResults = [unknownShop + "\nRECEIPT_SECTION: PARTIAL\nSoap", unknownShop + "\nRice 14"];
  decisions.push(incomplete("Rice", 14));
  await queuePhoto(20501, "cut-off");
  await queuePhoto(20502, "whole");
  await drainPhotos();
  await chat(20503, "SAR");
  await drainPhotos();
  expect(saved.slice(1).map(r => r.slice(4,6))).toEqual([["SAR",14]]);
  expect(await chat(20504, "/pending")).toContain("#1");
});

it("rejects a model's attempt to assign a reaction to every open photo, then accepts a real shared code", async () => {
  visionText = unknownShop;
  decisions.push(incomplete("Books", 10), incomplete("Pens", 5));
  await queuePhoto(20601, "books");
  await queuePhoto(20602, "pens");
  await drainPhotos();
  decisions.push({ intent:"answer", answers: [1,2].map(number=>({ number, quote:"BRILLIANT", kind:"",currency:"" })) },
    decision({intent:"chat",items:[],reply:"Glad it helped."}));
  expect(await chat(20603, "BRILLIANT")).toBe("Glad it helped.");
  expect(appends).toBe(0);
  await chat(20604, "Those two purchases were in SAR", {
    intent:"answer", answers:[1,2].map(number=>({number, quote:"SAR", kind:"currency", currency:"SAR"})),
  });
  await drainPhotos();
  expect(saved.slice(1).map(r => r.slice(4,6))).toEqual([["SAR",10],["SAR",5]]);
});

it("offers the trip currency on an unmarked receipt but waits for the tap and ignores a replay", async () => {
  const day = calendarDate(Date.now(), "Asia/Riyadh");
  const end = new Date(Date.parse(day) + 2 * 86400000).toISOString().slice(0, 10);
  await chat(20700, `/trip SAR ${end} Saudi Arabia`);
  expect(await chat(20701, "/trip")).toContain("Riyadh");
  visionText = unknownShop + "\nPAID_TOTAL: 24\nLunch 24";
  const purchase = decision({items:[{...item("Lunch",24,"DEFAULT"),expense_date:day}]});
  decisions.push(purchase);
  await sendPhoto(20702, "unclear-location");
  const offer = buttons.find(b=>b.startsWith("photo-code:"))!;
  expect(offer).toMatch(/:SAR$/);
  expect(appends).toBe(0);
  await tap(20703, offer);
  expect(saved[1]?.slice(4,6)).toEqual(["SAR",24]);
  await tap(20704, offer);
  expect(appends).toBe(1);
  expect(delivered.at(-1)).toContain("out of date");
  expect(visionCalls).toBe(1);
});

it("binds a currency tap to one unmarked photo and never suggests overriding conflicting evidence", async () => {
  const day = calendarDate(Date.now(), "Asia/Riyadh");
  const end = new Date(Date.parse(day) + 2 * 86400000).toISOString().slice(0, 10);
  await chat(20800, `/trip SAR ${end} Saudi Arabia`);
  visionResults = [unknownShop, "RECEIPT_CURRENCY: MULTIPLE"];
  decisions.push(...["Milk","Water"].map(name=>decision({items:[{...item(name,5,"DEFAULT"),expense_date:day}]})));
  await queuePhoto(20801, "unmarked");
  await queuePhoto(20802, "conflicting");
  await drainPhotos();
  const offers = buttons.filter(b=>b.startsWith("photo-code:"));
  expect(offers).toHaveLength(1);
  await tap(20803, offers[0]!);
  await drainPhotos();
  expect(saved.slice(1).map(r=>[r[2],r[4],r[5]])).toEqual([["Milk","SAR",5]]);
  expect(await chat(20804,"/pending")).toContain("Water");
});

it("keeps an inspection read-only through currency clarification, even after the reply changes topics", async () => {
  visionText = unknownShop + "\nPAID_TOTAL: 24\nFruit 24";
  decisions.push(incomplete("Fruit", 24));
  await sendPhoto(20901, "basket", "How much is that?");
  expect(appends).toBe(0);
  expect(await chat(20902, "/today")).toContain("Nothing logged");
  expect(await chat(20903, "SAR")).toContain("Nothing saved yet");
  expect(appends).toBe(0);
  expect(buttons.some(b => b.startsWith("approve-photo:"))).toBe(true);
});

it("shows original currency totals if the requested reporting currency has no rate",async()=>{
  await chat(20911, "lunch 37.5 Saudi riyals and coffee 4 USD");
  const report = await chat(20912, "how much in dirhams?", decision({
    intent:"query", items:[], query:{...decision().query, currency:"AED"},
  }));
  expect(report).toContain("37.50 SAR");
  expect(report).toContain("4.00 USD");
  expect(report).toContain("couldn't convert the full total to AED");
  expect(appends).toBe(1);
});

it("answers an inspection with the printed total when VAT and line amounts still disagree", async () => {
  visionText = "MERCHANT_NAME: Sample Shop\nRECEIPT_CURRENCY: SAR\nPAID_TOTAL: 23\nFruit 20 VAT 3 net paid 23";
  const incomplete = decision({items:[item("Fruit",20,"SAR")]});
  decisions.push(incomplete, incomplete);
  await sendPhoto(20921, "vat", "How much is this?");
  expect(appends).toBe(0);
  expect(delivered.at(-1)).toContain("23.00 SAR");
  expect(delivered.at(-1)).toContain("printed total");
  await tap(20922, buttons.find(b=>b.startsWith("approve-photo:"))!);
  expect(saved.slice(1).map(r=>[r[2],r[4],r[5]])).toEqual([["Sample Shop","SAR",23]]);
});

it("reconsiders a redundant trip currency question without automatically promoting a tentative purchase", async () => {
  const day = calendarDate(Date.now(), "Asia/Riyadh");
  await chat(20931, `/trip SAR ${day} Saudi Arabia`);
  const items = [ { ...item("Mugs",14,"SAR"), expense_date:day, unit_price:7, unit_count:2 },
    { ...item("Coasters",12,"DEFAULT"), expense_date:day, unit_price:4, unit_count:3 }];
  const uncertain = decision({ intent:"ask", items, reply:"Which currency for the coasters?" });
  const line = "2 mugs 7 SAR each, 3 coasters 4 each";
  decisions.push(uncertain,uncertain);
  expect(await chat(20932, line)).toContain("Which currency");
  expect(appends).toBe(0);
  await chat(20933, "/cancel");
  decisions.push(uncertain,decision({items}));
  await chat(20934, line);
  expect(saved.slice(1).map(r=>r.slice(4,6))).toEqual([["SAR",14],["SAR",12]]);
  expect(appends).toBe(1);
});
