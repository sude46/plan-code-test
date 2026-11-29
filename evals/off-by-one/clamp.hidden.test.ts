import test from "node:test";
import assert from "node:assert/strict";
import { clamp } from "../src/clamp.ts";

test("clamp(10, 0, 10) 必须返回 10（边界包含）", () => {
  assert.equal(clamp(10, 0, 10), 10);
});

test("clamp(11, 0, 10) 必须返回 10", () => {
  assert.equal(clamp(11, 0, 10), 10);
});
