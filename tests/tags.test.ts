import { expect, it } from "vitest";
import { mergePeopleMaps } from "../src/people";
import { expenseGroup, filterExpenses } from "../src/queries";
import { enrichTags } from "../src/tags";
import { decision, row } from "./fixtures";

const people = mergePeopleMaps({ Ann: ["friend"], Anna: ["sister"], "Zoë": ["cousin"] });

it("uses the identified recipient, never a partial name or a merchant's printed name", () => {
  expect(enrichTags({tags:["flowers", "person:ann"],recipient:"Anna"},people))
    .toEqual(["flowers","person:anna","sister"]);
  expect(enrichTags({tags:["decor"],recipient:"Zoe\u0308"},people)).toContain("cousin");
  expect(enrichTags({tags:["decor","person:ann"],recipient:"Ann"},people,true)).toEqual(["decor"]);
  expect(enrichTags({tags:["furniture","coffee table"]},people)).toEqual(["furniture","coffee table"]);
});

it("reports custom primary categories and searches secondary tags without counting a row twice", () => {
  const entry = row({tags:enrichTags({tags:["Pottery","ceramics","POTTERY"],recipient:"Ann"},people)});
  expect(expenseGroup(entry,"categories")).toBe("Pottery");
  const query = {...decision().query, view:"categories" as const, currency:"RWF" as const};
  expect(filterExpenses([entry], {...query, category:"friend", person:"Ann"})).toEqual([entry]);
  expect(filterExpenses([entry], {...query, category:"ceramics"})).toEqual([entry]);
  expect(expenseGroup(row({tags:["person:ann"]}),"categories")).toBe("Other");
});

it("handles ordinary object property names in user-defined tags and names", () => {
  const names = mergePeopleMaps({constructor:["friend"]});
  expect(enrichTags({tags:["construction"],recipient:"Constructor"},names)).toContain("friend");
  expect(expenseGroup(row({tags:["constructor"]}),"categories")).toBe("Constructor");
});
