import { expect, it } from "vitest";
import { withCalendar } from "../../src/calendar";
import { evaluateScenario, scenarioNames } from "../model-cases";

// Explicit opt-in only. Use a dedicated test key for the paid checks.
const key = process.env.EXPENSE_EVAL_KEY;
if (!key) throw Error("Set EXPENSE_EVAL_KEY to a test OpenAI key to run the paid model evaluations.");
const trips = [{ name: "Saudi Arabia", currency: "SAR" as const, from: "2020-01-01", to: "2099-12-31" }];

it.each(scenarioNames)("live GPT scenario %s", async (name) => {
  const outcome = await withCalendar(trips, () => evaluateScenario(key, name));
  expect(outcome, name).toMatchObject({ pass: true });
});
