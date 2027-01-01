import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/google-auth",()=>({getSheetsAccessToken:vi.fn(async()=>"fake")}));
import { appendExpenseRows, applySheetStyle, deleteLastExpenseRow, ensureSheetLayout, listExpenseRows, updateExpenseRow } from "../src/sheets";
import { summaryRowCount, summaryValues } from "../src/summary-grid.mjs";
import { row } from "./fixtures";
import { applyAppend } from "./sheets-fixture";
import type { ConvertedRow } from "../src/types";
const env={KV:{get:async()=>"ok"},GOOGLE_SHEET_ID:"test",GOOGLE_SERVICE_ACCOUNT_JSON:"{}"} as unknown as Env;
const converted:ConvertedRow={...row(),fx:{rwfPerUsd:1500,ngnPerUsd:1600,fxDate:"2026-10-01",source:"test"}};
beforeEach(()=>vi.stubGlobal("fetch",vi.fn()));
afterEach(()=>vi.unstubAllGlobals());
describe("sheet persistence boundaries",()=>{
  it("appends from column A across gaps and sparse trailing fields, with literal text and stable IDs", async () => {
    const saved: unknown[][] = [["Header"], [], ["old", "2026-10-01", "prior"]];
    saved[2]![21] = "optional field";
    const writes: string[] = [];
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (init?.method === "GET") return Response.json({ sheets: [{ properties: { sheetId: 7, title: "Expenses" } }] });
      writes.push(String(url));
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({
        requests: [{ appendCells: { sheetId: 7, fields: "userEnteredValue,textFormatRuns" } }],
        includeSpreadsheetInResponse: true, responseIncludeGridData: true, responseRanges: ["Expenses!S:S"],
      });
      const append = body.requests[0].appendCells;
      expect(append.rows[0].values[3].textFormatRuns[0].startIndex).toBe(0);
      expect(append.rows[0].values).toHaveLength(22);
      return Response.json(applyAppend(saved, append));
    });
    const positions = await Promise.all([
      appendExpenseRows(env, [{ ...converted, entryId: "one", description: "=1+1" }]),
      appendExpenseRows(env, [{ ...converted, entryId: "two" }, { ...converted, entryId: "three" }]),
    ]);
    expect(positions).toEqual([[4], [5, 6]]);
    expect(writes).toHaveLength(2);
    expect(writes.every(url => url.includes(":batchUpdate?fields=updatedSpreadsheet"))).toBe(true);
    expect(saved[2]![21]).toBe("optional field");
    expect(saved[3]!.slice(0, 6)).toEqual([expect.any(String), "2026-10-01", "=1+1", "food", "RWF", 6000]);
    expect(saved.slice(3).map(row => row[18])).toEqual(["one", "two", "three"]);
  });

  it("does not retry a failed append that may already have committed", async () => {
    let appends = 0;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (init?.method === "POST") { appends++; return new Response("unavailable", { status: 503 }); }
      if (String(url).includes("/values/")) return Response.json({ values: [["Header"]] });
      return Response.json({ sheets: [{ properties: { sheetId: 0, title: "Expenses" } }] });
    });
    await expect(appendExpenseRows(env, [converted])).rejects.toThrow("503");
    expect(appends).toBe(1);
  });

  it("rejects duplicate IDs in one batch before writing", async () => {
    const entry = { ...converted, entryId: "repeated" };
    await expect(appendExpenseRows(env, [entry, entry])).rejects.toThrow(/Duplicate entry IDs/);
    expect(fetch).not.toHaveBeenCalled();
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

describe("Summary dashboard", () => {
  it("groups amounts without invalid QUERY format clauses or masking errors", () => {
    const grid = summaryValues();
    const queries = [grid[11]![0]!, grid[18]![0]!, grid[43]![0]!];
    for (const formula of queries) {
      expect(formula).toMatch(/^=IF\(COUNTA\(Expenses!\w2:\w\)=0,"",QUERY\(/);
      expect(formula).not.toMatch(/\bformat\b|IFERROR/i);
      expect(formula).toContain("group by Col1");
      expect(formula).toContain("label Col1 '', count(Col1) ''");
    }
    expect(queries[0]).toContain("sum(Col3), sum(Col4), sum(Col5)");
    expect(queries[0]).toContain("limit 5");
    expect(queries[1]).toContain('IF(ISNUMBER(Expenses!B2:B),TEXT(Expenses!B2:B,"yyyy-mm-dd"),Expenses!B2:B)');
    expect(queries[1]).toContain("order by Col1 desc limit 21");
    expect(queries[2]).toContain('IF(Expenses!D2:D="","Untagged",Expenses!D2:D)');
    expect(queries[2]).toContain("Expenses!G2:I");
    expect(queries[2]).not.toContain("limit");
  });

  it("leaves room for every tag combination without shrinking an existing grid", () => {
    expect(summaryRowCount(1200)).toBe(43 + 1199);
    expect(summaryRowCount(1000, 2000)).toBe(2000);
    expect(summaryRowCount(3)).toBeGreaterThanOrEqual(44);
  });

  it("creates and formats enough rows before writing the live formulas", async () => {
    const calls: { path: string; body: string }[] = [];
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const path = decodeURIComponent(String(url));
      const body = String(init?.body ?? "");
      calls.push({ path, body });
      if (body.includes('"addSheet"')) {
        return Response.json({ replies: [{ addSheet: { properties: { sheetId: 4 } } }] });
      }
      return Response.json({ sheets: [{ properties: {
        sheetId: 0, title: "Expenses", gridProperties: { rowCount: 1200, columnCount: 26 },
      } }] });
    });
    await applySheetStyle("fake", "test");
    const create = calls.find(c => c.body.includes('"addSheet"'));
    const style = calls.findIndex(c => c.body.includes('"wrapStrategy":"WRAP"') && c.body.includes('"sheetId":4'));
    const write = calls.findIndex(c => c.path.includes("Summary!A1:E44"));
    expect(create?.body).toContain('"rowCount":1242');
    expect(style).toBeGreaterThan(-1);
    expect(calls[style]?.body).toContain('"endRowIndex":1242');
    expect(write).toBeGreaterThan(style);
    expect(JSON.parse(calls[write]!.body).values).toEqual(summaryValues());
    expect(calls[write]!.path).toContain("valueInputOption=USER_ENTERED");
  });
});

it("upgrades the header and reads legacy rows without clearing the existing dashboard", async () => {
  const kv = { get: async () => null, put: vi.fn() };
  const upgraded = { ...env, KV: kv } as unknown as Env;
  const changes: string[] = [];
  const existing = ["logged","2026-10-01","coffee","food","USD",2,3000,3200,2,1500,1600,"test","2026-10-01","coffee $2"];
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    const path = decodeURIComponent(String(url));
    if (init?.method !== "GET") changes.push(path + " " + String(init?.body));
    if (path.includes("Summary!A1:E44") && init?.method === "GET") {
      const values = summaryValues();
      values[9] = ["By currency you paid in"];
      values[11] = [`=IFERROR(QUERY(Expenses!E2:I,"select Col1, count(Col1), sum(Col3), sum(Col4), sum(Col5) where Col1 is not null group by Col1 label count(Col1) '', sum(Col3) '', sum(Col4) '', sum(Col5) '' format Col3 '#,##0', Col4 '#,##0.00', Col5 '#,##0.00'",0),"")`];
      return Response.json({ values });
    }
    if (path.includes("Expenses!A:V") && init?.method === "GET") return Response.json({values:[["header"],existing]});
    if (path.includes(":batchUpdate?fields=")) {
      return Response.json(applyAppend([["Header"], existing], JSON.parse(String(init?.body)).requests[0].appendCells));
    }
    return Response.json({ sheets:[{properties:{sheetId:0,title:"Expenses"}},{properties:{sheetId:1,title:"Summary"}}] });
  });
  expect(await listExpenseRows(upgraded)).toMatchObject([{ currencyOriginal:"USD", amountOriginal:2, rawText:"coffee $2" }]);
  expect(changes).toEqual([]);
  await appendExpenseRows(upgraded, [{ ...converted, paymentMethod:"card", trip:"Saudi Arabia" }]);
  expect(changes.some(path => path.includes("Expenses!A1:V1"))).toBe(true);
  expect(changes.some(change => change.includes(JSON.stringify(summaryValues()[11]![0])))).toBe(true);
  expect(changes.some(change => change.includes("Summary!A1:E44"))).toBe(false);
  expect(changes.some(path => path.includes(":clear"))).toBe(false);
});

it("upgrades only original dashboard formulas once and leaves custom cells alone", async () => {
  const cache = new Map([["sheet:layout:v12", "ok"]]);
  const kv = { get: async (key: string) => cache.get(key), put: async (key: string, value: string) => cache.set(key, value) };
  const active = { ...env, KV: kv } as unknown as Env;
  const values = summaryValues();
  values[0] = ["Personalized title"];
  values[11] = [`=IFERROR(QUERY(Expenses!E2:I,"select Col1, count(Col1), sum(Col3), sum(Col4), sum(Col5) where Col1 is not null group by Col1 order by count(Col1) desc limit 5 label count(Col1) '', sum(Col3) '', sum(Col4) '', sum(Col5) '' format Col3 '#,##0', Col4 '#,##0.00', Col5 '#,##0.00'",0),"")`];
  values[18] = [`=IFERROR(QUERY({ARRAYFORMULA(IF(ISNUMBER(Expenses!B2:B),TEXT(Expenses!B2:B,"yyyy-mm-dd"),Expenses!B2:B)),Expenses!C2:I},"select Col1, count(Col1), sum(Col6), sum(Col7), sum(Col8) where Col1 is not null group by Col1 order by Col1 desc limit 21 label count(Col1) '', sum(Col6) '', sum(Col7) '', sum(Col8) '' format Col6 '#,##0', Col7 '#,##0.00', Col8 '#,##0.00'",0),"")`];
  values[41] = ["By tags"];
  values[43] = [`=IFERROR(QUERY(Expenses!D2:I,"select Col1, count(Col1), sum(Col4), sum(Col5), sum(Col6) where Col1 is not null group by Col1 order by sum(Col4) desc label count(Col1) '', sum(Col4) '', sum(Col5) '', sum(Col6) '' format Col4 '#,##0', Col5 '#,##0.00', Col6 '#,##0.00'",0),"")`];
  const writes: Array<{ updateCells?: { start: { rowIndex: number } } }> = [];
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (init?.method === "POST") {
      writes.push(...JSON.parse(String(init.body)).requests);
      return Response.json({});
    }
    if (String(url).includes("/values/")) return Response.json({ values });
    return Response.json({ sheets: [
      { properties: { sheetId: 0, title: "Expenses", gridProperties: { rowCount: 1000 } } },
      { properties: { sheetId: 2, title: "Summary", gridProperties: { rowCount: 80 } } },
    ] });
  });
  await ensureSheetLayout(active);
  await ensureSheetLayout(active);
  expect(writes).toContainEqual({ appendDimension: { sheetId: 2, dimension: "ROWS", length: 962 } });
  expect(writes.flatMap(op => op.updateCells ? [op.updateCells.start.rowIndex] : [])).toEqual([11, 18, 41, 43]);
  expect(fetch).toHaveBeenCalledTimes(3);
  for (const index of [11, 18, 43]) {
    expect(JSON.stringify(writes)).toContain(JSON.stringify(summaryValues()[index]![0]));
  }
  cache.delete("sheet:layout:v12:summary-v2");
  values[11]![0] = values[11]![0]!.replace("limit 5", "limit 3");
  values[18] = ["=TODAY()"];
  values[43] = ["My own labels"];
  writes.length = 0;
  await ensureSheetLayout(active);
  expect(writes).toEqual([]);
});

describe("confirmation after lost Sheets responses", () => {
  it("does not confirm a shifted row or submit another write", async () => {
    let appends = 0;
    const saved: unknown[][] = [["Header"]];
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (init?.method === "POST") {
        appends++;
        const result = applyAppend(saved, JSON.parse(String(init.body)).requests[0].appendCells);
        saved[1] = [...Array(10).fill(""), ...saved[1]!];
        result.updatedSpreadsheet.sheets[0]!.data[0]!.startColumn += 10;
        return Response.json(result);
      }
      if (String(url).includes("/values/")) return Response.json({ values: saved });
      return Response.json({ sheets: [{ properties: { sheetId: 0, title: "Expenses" } }] });
    });
    await expect(appendExpenseRows(env, [converted])).rejects.toMatchObject({ name: "SheetsError", reason: "invalid" });
    expect(appends).toBe(1);
  });

  it("checks the saved row when the response omits the ID column", async () => {
    let appends = 0;
    const saved: unknown[][] = [["Header"], []];
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (init?.method === "POST") {
        appends++;
        applyAppend(saved, JSON.parse(String(init.body)).requests[0].appendCells);
        return Response.json({ replies: [{}] });
      }
      if (String(url).includes("/values/")) return Response.json({ values: saved });
      return Response.json({ sheets: [{ properties: { sheetId: 0, title: "Expenses" } }] });
    });
    await expect(appendExpenseRows(env, [converted])).resolves.toEqual([3]);
    expect(appends).toBe(1);
    expect(saved[2]![18]).toBeTruthy();
  });

  it.each(["complete","partial","repeat","changed"])("checks %s writes by ID without resubmitting", async state=>{
    let appends = 0;
    const entries = ["a","b"].map(entryId=>({...converted,entryId,description:"Tea " + entryId}));
    let rows: unknown[][] = [];
    vi.mocked(fetch).mockImplementation(async(url,init)=>{
      if (String(url).includes(":batchUpdate")) {
        appends++;
        applyAppend(rows, JSON.parse(String(init?.body)).requests[0].appendCells);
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
