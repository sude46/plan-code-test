import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";

test("loadConfig 必须返回 Promise（异步化）", () => {
  const result = loadConfig('{"name":"demo"}');
  assert.equal(typeof (result as { then?: unknown }).then, "function");
});
