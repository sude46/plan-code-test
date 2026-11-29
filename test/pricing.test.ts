import test from "node:test";
import assert from "node:assert/strict";

import { costCNY, isPeak } from "../src/roles/pricing.ts";

test("isPeak：北京时间工作日 9-12 / 14-18 为高峰，其余空闲", () => {
  assert.equal(isPeak(new Date("2026-11-30T01:30:00Z")), true); // 周一 09:30
  assert.equal(isPeak(new Date("2026-11-30T05:00:00Z")), false); // 周一 13:00
  assert.equal(isPeak(new Date("2026-11-30T06:00:00Z")), true); // 周一 14:00
  assert.equal(isPeak(new Date("2026-11-28T02:00:00Z")), false); // 周六 10:00
});

test("costCNY：按官方单价计算，未知模型返回 undefined", () => {
  const idle = new Date("2026-11-30T15:00:00Z"); // 周一 23:00，空闲
  const cost = costCNY("deepseek-flash", { inputTokens: 1_000_000, outputTokens: 1_000_000 }, idle);
  assert.equal(cost, 5); // 1 + 4
  const pro = costCNY("deepseek-v4-pro", { inputTokens: 1_000_000, outputTokens: 1_000_000 }, idle);
  assert.equal(pro, 18); // 4.5 + 13.5
  assert.equal(costCNY("unknown", { inputTokens: 1, outputTokens: 1 }), undefined);
});

test("costCNY：缓存命中输入按命中价", () => {
  const idle = new Date("2026-11-30T15:00:00Z");
  const cost = costCNY(
    "deepseek-flash",
    { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, outputTokens: 0 },
    idle,
  );
  assert.equal(cost, 0.02);
});
