import { describe, expect, it } from "vitest";
import { answerExpenseQuery, filterExpenses, renderQueryTemplate } from "../src/queries";
import { formatLoggedMany } from "../src/format";
import type { ConvertedRow, ExpenseQuery } from "../src/types";
import { row } from "./fixtures";
const query: ExpenseQuery = { from:"2026-09-01",to:"2026-09-30",category:"food",person:"",search:"",currency:"RWF",view:"total" };
const rows = [
  row({rowNumber:2,expenseDate:"2026-09-30",description:"bread",amountOriginal:2000,amountRwf:2000}),
  row({rowNumber:3,expenseDate:"2026-09-30",description:"taxi",tags:["transport"],amountOriginal:500,amountRwf:500}),
  row({rowNumber:4,expenseDate:"2026-10-01",description:"bread",amountOriginal:4000,amountRwf:4000}),
  row({rowNumber:5,expenseDate:"2026-09-01",description:"coffee",currencyOriginal:"USD",amountOriginal:2,amountRwf:3000}),
];
describe("ledger-backed answers",()=>{
  it("filters category and inclusive calendar dates before summing saved conversions",()=>{
    expect(filterExpenses(rows,query).map(r=>r.rowNumber)).toEqual([2,5]);
    const answer=answerExpenseQuery(rows,query);
    expect(answer).toContain("about 5,000 RWF on food in September 2026, across 2 expenses");
    expect(answer).toContain("saved with each expense");
  });
  it("does not confuse similar recipient names",()=>{
    const people=[row({description:"sent to Ann",tags:["ann"]}),row({description:"sent to Anna",tags:["anna"]})];
    expect(filterExpenses(people,{...query,from:"",to:"",category:"",person:"Ann"})).toHaveLength(1);
  });
  it("supports merchant/product searches and row references",()=>{
    const answer=answerExpenseQuery(rows,{...query,category:"",search:"bread",view:"list"});
    expect(answer).toContain("bread — 2,000 RWF (2026-09-30, #2)"); expect(answer).not.toContain("#4");
  });
  it("reports no saved matches without implying that nothing was spent",()=>{
    expect(answerExpenseQuery(rows,{...query,search:"oranges"})).toContain("couldn't find any saved expenses");
  });
  it("does not add different original currencies together in confirmations",()=>{
    const converted:ConvertedRow[]=rows.map(r=>({...r,fx:{rwfPerUsd:1500,ngnPerUsd:1600,source:"test",fxDate:r.rateDate}}));
    const answer=formatLoggedMany(converted);
    expect(answer).toContain("6,500 RWF · 2.00 USD"); expect(answer).not.toContain("6,502");
  });
});

it("resolves exact calendar windows across year boundaries",async()=>{
  const { vi }=await import("vitest");
  const { queryDateHints }=await import("../src/dates");
  vi.useFakeTimers();vi.setSystemTime(new Date("2027-01-01T10:00:00Z"));
  try{
    const hints=JSON.parse(queryDateHints());
    expect(hints.lastMonth).toEqual(["2026-12-01","2026-12-31"]);
    expect(hints.thisWeek).toEqual(["2026-12-28","2027-01-03"]);
  }finally{vi.useRealTimers();}
});

it("matches an explicitly recorded recipient even when absent from the description",()=>{
  expect(filterExpenses([row({description:"rent",tags:["rent","person:alex"]})],
    {...query,from:"",to:"",category:"",person:"Alex"})).toHaveLength(1);
});

it("computes period comparisons using identical filters and stored conversions",()=>{
  const answer=answerExpenseQuery(rows,{...query,from:"2026-10-01",to:"2026-10-31",compareFrom:"2026-09-01",compareTo:"2026-09-30"});
  expect(answer).toContain("4,000 RWF");
  expect(answer).toContain("1,000 RWF less than about 5,000 RWF in September 2026");
});

it("does not call an empty comparison period zero spending",()=>{
  const answer=answerExpenseQuery(rows,{...query,compareFrom:"2026-08-01",compareTo:"2026-08-31"});
  expect(answer).toContain("don't have any matching entries in August 2026 to compare against");
  expect(answer).not.toContain("more than");
});

it("groups each expense once even when its tags overlap",()=>{
  const answer=answerExpenseQuery([row({description:"Bread",tags:["food","groceries"],amountOriginal:2000}),
    row({description:"bread",tags:["food"],amountOriginal:3000})],{...query,from:"",to:"",category:"",view:"breakdown"});
  expect(answer).toContain("Bread — 5,000 RWF (2)");
  expect(answer.match(/• /g)).toHaveLength(1);
});

it("allows natural wording while substituting exact computed facts",()=>{
  const answer=answerExpenseQuery(rows,query,"For {period}, you've logged {total} {subject}.");
  expect(answer).toContain("For in September 2026, you've logged about 5,000 RWF on food.");
  const facts={total:"5,000 RWF",subject:"on food",period:"in September 2026",count:"2"};
  for(const template of ["You spent 999 {total} {subject} {period}","{total} {subject} {period} {unknown}",
    "{total} {subject} {period} {constructor}","A million: {total} {subject} {period}","Nothing: {total} {subject} {period}"]){
    expect(renderQueryTemplate(template,facts)).toBeNull();
  }
});

it("anchors recently to thirty inclusive days in the ledger timezone", async () => {
  const { vi } = await import("vitest");
  const { queryDateHints } = await import("../src/dates");
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-31T22:05:00Z"));
  try { expect(JSON.parse(queryDateHints()).recently).toEqual(["2026-12-03","2027-01-01"]); }
  finally { vi.useRealTimers(); }
});

it("answers a lookup in the paid currencies without needing FX or implying a total", async () => {
  const {queryNeedsExchangeRate} = await import("../src/queries");
  const lookup = {...query, view:"lookup" as const, currency:"SAR" as const};
  expect(queryNeedsExchangeRate(rows, lookup)).toBe(false);
  expect(answerExpenseQuery(rows, lookup)).toContain("coffee — 2.00 USD");
  expect(answerExpenseQuery(rows, {...lookup,category:"concerts"})).toContain("couldn’t find any saved entries");
});

it("keeps the display and follow-up selection to the same five most recent hits", async () => {
  const {listedEntries} = await import("../src/queries");
  const many=Array.from({length:7},(_,i)=>row({rowNumber: i+2, expenseDate:"2026-09-10"}));
  expect(listedEntries(many,"lookup").map(r=>r.rowNumber)).toEqual([8,7,6,5,4]);
  const reply=answerExpenseQuery(many,{...query,view:"lookup"});
  expect(reply).toContain("7 saved entries");
  expect(reply).toContain("#4)");
  expect(reply).not.toContain("#3)");
});
