import test from "node:test";
import assert from "node:assert/strict";
import { clamp } from "../src/clamp.ts";

test("clamp 把低于下限的值抬到 min", () => {
  assert.equal(clamp(-1, 0, 10), 0);
});

test("clamp 保留区间内的值", () => {
  assert.equal(clamp(5, 0, 10), 5);
});
