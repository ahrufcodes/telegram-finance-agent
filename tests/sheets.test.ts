import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/google-auth",()=>({getSheetsAccessToken:vi.fn(async()=>"fake")}));
import { appendExpenseRows, deleteLastExpenseRow, listExpenseRows, updateExpenseRow } from "../src/sheets";
import { row } from "./fixtures";
import type { ConvertedRow } from "../src/types";
const env={KV:{get:async()=>"ok"},GOOGLE_SHEET_ID:"test",GOOGLE_SERVICE_ACCOUNT_JSON:"{}"} as unknown as Env;
const converted:ConvertedRow={...row(),fx:{rwfPerUsd:1500,ngnPerUsd:1600,fxDate:"2026-10-01",source:"test"}};
beforeEach(()=>vi.stubGlobal("fetch",vi.fn()));
afterEach(()=>vi.unstubAllGlobals());
describe("sheet persistence boundaries",()=>{
  it("allocates concurrent append rows through Sheets and treats text as data",async()=>{
    let next=2;
    const calls:Array<{url:string;method:string;body:unknown}>=[];
    vi.mocked(fetch).mockImplementation(async(url,init)=>{
      const u=String(url);calls.push({url:u,method:init?.method||"GET",body:init?.body?JSON.parse(init.body as string):null});
      if(u.includes(":append")){const n=next++;return Response.json({updates:{updatedRange:`Expenses!A${n}:N${n}`}});}
      return Response.json({sheets:[{properties:{sheetId:0,title:"Expenses"}}]});
    });
    const positions=await Promise.all([appendExpenseRows(env,[{...converted,description:"=1+1"}]),appendExpenseRows(env,[converted])]);
    expect(positions).toEqual([[2],[3]]);
    const appends=calls.filter(call=>call.url.includes(":append"));
    expect(appends).toHaveLength(2);expect(appends[0]!.url).toContain("valueInputOption=RAW");
    expect(appends[0]!.body).toMatchObject({values:[[expect.any(String),expect.any(String),"=1+1",expect.any(String),expect.any(String),expect.any(Number),expect.any(Number),expect.any(Number),expect.any(Number),expect.any(Number),expect.any(Number),expect.any(String),expect.any(String),expect.any(String),1500,"","","","","","",""]]});
  });
  it("does not retry a failed append that may already have committed",async()=>{
    let appends=0;
    vi.mocked(fetch).mockImplementation(async(url)=>{
      if(String(url).includes(":append")){appends++;return new Response("unavailable",{status:503});}
      return Response.json({sheets:[{properties:{sheetId:0,title:"Expenses"}}]});
    });
    await expect(appendExpenseRows(env,[converted])).rejects.toThrow("503");expect(appends).toBe(1);
  });
  it("does not repeat deletion after an ambiguous server error",async()=>{
    let deletes=0;
    vi.mocked(fetch).mockImplementation(async(url,init)=>{
      if(init?.method==="POST"){deletes++;return new Response("unavailable",{status:503});}
      if(String(url).includes("/values/"))return Response.json({values:[["header"],["logged","2026-10-01","bread","food","RWF",2000]]});
      return Response.json({sheets:[{properties:{sheetId:0,title:"Expenses"}}]});
    });
    await expect(deleteLastExpenseRow(env)).rejects.toThrow("503");expect(deletes).toBe(1);
  });
  it("reads for queries without issuing layout or other writes",async()=>{
    vi.mocked(fetch).mockResolvedValue(Response.json({values:[]}));
    expect(await listExpenseRows(env)).toEqual([]);
    expect(fetch).toHaveBeenCalledOnce();expect(vi.mocked(fetch).mock.calls[0]![1]?.method).toBe("GET");
  });
  it("uses RAW for user edits too",async()=>{
    vi.mocked(fetch).mockImplementation(async()=>Response.json({sheets:[{properties:{sheetId:0,title:"Expenses"}}]}));
    await updateExpenseRow(env,2,{...converted,description:"=SUM(A1:A2)"},"original");
    const put=vi.mocked(fetch).mock.calls.find(([,options])=>options?.method==="PUT");
    expect(String(put?.[0])).toContain("valueInputOption=RAW");
  });
});

it("upgrades the header and reads legacy rows without clearing the existing dashboard", async () => {
  const kv = { get: async () => null, put: vi.fn() };
  const upgraded = { ...env, KV: kv } as unknown as Env;
  const changes: string[] = [];
  const existing = ["logged","2026-10-01","coffee","food","USD",2,3000,3200,2,1500,1600,"test","2026-10-01","coffee $2"];
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    const path = decodeURIComponent(String(url));
    if (init?.method !== "GET") changes.push(path);
    if (path.includes("Summary!A10:A12") && init?.method === "GET") {
      return Response.json({ values: [["By currency you paid in"], ["Paid in"], ["=IFERROR(QUERY(Expenses!E2:I,"]] });
    }
    if (path.includes("Expenses!A:V") && init?.method === "GET") return Response.json({values:[["header"],existing]});
    if (path.includes(":append")) return Response.json({updates:{updatedRange:"Expenses!A3:R3"}});
    return Response.json({ sheets:[{properties:{sheetId:0,title:"Expenses"}},{properties:{sheetId:1,title:"Summary"}}] });
  });
  expect(await listExpenseRows(upgraded)).toMatchObject([{ currencyOriginal:"USD", amountOriginal:2, rawText:"coffee $2" }]);
  expect(changes).toEqual([]);
  await appendExpenseRows(upgraded, [{ ...converted, paymentMethod:"card", trip:"Saudi Arabia" }]);
  expect(changes.some(path => path.includes("Expenses!A1:V1"))).toBe(true);
  expect(changes.some(path => path.includes("Summary!A10:A12"))).toBe(true);
  expect(changes.some(path => path.includes(":clear"))).toBe(false);
});

describe("confirmation after lost Sheets responses", () => {
  it.each(["complete","partial","repeat","changed"])("checks %s writes by ID without resubmitting", async state=>{
    let appends = 0;
    const entries = ["a","b"].map(entryId=>({...converted,entryId,description:"Tea " + entryId}));
    let rows: unknown[][] = [];
    vi.mocked(fetch).mockImplementation(async(url,init)=>{
      if (String(url).includes(":append")) {
        appends++;
        rows = JSON.parse(String(init?.body)).values;
        if (state === "partial") rows.pop();
        if (state === "repeat") rows[1] = rows[0]!;
        if (state === "changed") rows[0]![5] = 2;
        throw new Error("lost response");
      }
      if (String(url).includes("/values/")) return Response.json({values:[["Header"], ...rows]});
      return Response.json({sheets:[{properties:{sheetId:0,title:"Expenses"}}]});
    });
    const result = appendExpenseRows(env,entries);
    if (state === "complete") await expect(result).resolves.toEqual([2,3]);
    else await expect(result).rejects.toMatchObject({name:"SheetsError", method:"POST", reason:"connection"});
    expect(appends).toBe(1);
  });
});

it("treats a missing Expenses tab as empty without leaking the provider response",async()=>{
  vi.mocked(fetch).mockImplementation(async()=> Response.json({error:{message:"Unable to parse range: private-value"}},{status:400}));
  expect(await listExpenseRows(env)).toEqual([]);
  vi.mocked(fetch).mockImplementation(async()=>Response.json({error:{message:"private-value"}},{status:403}));
  await expect(listExpenseRows(env)).rejects.toThrow(/^Sheets GET failed \(403\)$/);
});

describe("safe Sheets failures", () => {
  it.each([401, 403, 404, 429, 503])("reports the final Google status after any retries (%i)", async status => {
    vi.useFakeTimers();
    try {
      vi.mocked(fetch).mockImplementation(async () => Response.json({error:{message:"sensitive"}}, {status}));
      const failure = listExpenseRows(env).catch(error => error);
      await vi.runAllTimersAsync();
      const error = await failure;
      expect(error.details).toMatchObject({operation:"sheets", method:"GET", status});
      expect(error.message + error.reply(false)).not.toContain("sensitive");
      expect(fetch).toHaveBeenCalledTimes(status === 429 || status >= 500 ? 4 : 1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("distinguishes a timeout from a malformed response and an empty sheet", async () => {
    vi.mocked(fetch)
      .mockRejectedValueOnce(new DOMException("private URL", "TimeoutError"))
      .mockResolvedValueOnce(new Response("private, invalid JSON"))
      .mockResolvedValueOnce(Response.json({values:["invalid row"]}))
      .mockResolvedValueOnce(Response.json({range:"Expenses!A1"}));
    await expect(listExpenseRows(env)).rejects.toMatchObject({method:"GET", reason:"timeout"});
    for (let i = 0; i < 2; i++)
      await expect(listExpenseRows(env)).rejects.toMatchObject({method:"GET", reason:"invalid"});
    expect(await listExpenseRows(env)).toEqual([]);
  });
});
