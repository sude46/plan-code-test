import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";

test("loadConfig 能解析合法 JSON", async () => {
  const config = await loadConfig('{"name":"demo"}');
  assert.equal(config.name, "demo");
});

test("loadConfig 对非法配置报错", async () => {
  await assert.rejects(async () => {
    await loadConfig('{"nope":1}');
  }, /name 缺失/);
});
