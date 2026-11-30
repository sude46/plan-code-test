import test from "node:test";
import assert from "node:assert/strict";

import {
  BudgetExceededError,
  assertBudget,
  budgetReason,
} from "../src/roles/budget.ts";

const limits = { maxModelCalls: 10, maxCostPerRun: 5, timeoutMs: 60_000 };

test("budgetReason：未超限返回 undefined", () => {
  assert.equal(budgetReason({ calls: 9, costCNY: 4.9, elapsedMs: 59_000 }, limits), undefined);
});

test("budgetReason：调用数/成本/耗时分别触发", () => {
  assert.match(budgetReason({ calls: 10, costCNY: 0, elapsedMs: 0 }, limits) ?? "", /模型调用/);
  assert.match(budgetReason({ calls: 0, costCNY: 5, elapsedMs: 0 }, limits) ?? "", /成本/);
  assert.match(budgetReason({ calls: 0, costCNY: 0, elapsedMs: 60_001 }, limits) ?? "", /耗时/);
});

test("assertBudget：超限抛 BUDGET_EXHAUSTED，未超限不抛", () => {
  assert.doesNotThrow(() => assertBudget(() => undefined));
  assert.throws(
    () => assertBudget(() => "成本 5/5 元"),
    (error: unknown) => error instanceof BudgetExceededError && error.code === "BUDGET_EXHAUSTED",
  );
});
