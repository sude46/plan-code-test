import test from "node:test";
import assert from "node:assert/strict";

import { ReadBudget } from "../src/context/read-budget.ts";

test("ReadBudget：限制不同文件数，但允许重复读已缓存路径", () => {
  const budget = new ReadBudget(2);
  assert.equal(budget.allow("a.ts"), true);
  assert.equal(budget.allow("b.ts"), true);
  assert.equal(budget.allow("a.ts"), true, "重复读不占新预算");
  assert.equal(budget.allow("c.ts"), false, "第 3 个不同文件被拒绝");
  assert.equal(budget.size, 2);
});
