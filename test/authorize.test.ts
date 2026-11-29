import test from "node:test";
import assert from "node:assert/strict";

import { approveAuthorize } from "../src/graph/authorize.ts";

const inventory = ["src/a.ts", "src/b.ts", "test/a.test.ts"];

test("authorize：接受 inventory 内的非测试文件，最多 3 个", () => {
  const decision = approveAuthorize(["src/b.ts"], inventory, ["src/a.ts"]);
  assert.deepEqual(decision.accepted, ["src/b.ts"]);
  assert.deepEqual(decision.rejected, []);
});

test("authorize：测试文件 / 不存在 / 越界一律拒绝", () => {
  const decision = approveAuthorize(["test/a.test.ts", "src/nope.ts", "../x"], inventory, []);
  assert.deepEqual(decision.accepted, []);
  assert.equal(decision.rejected.length, 3);
});

test("authorize：已有授权不重复接受；超过 3 个截断", () => {
  const decision = approveAuthorize(["src/a.ts", "src/b.ts", "src/c.ts"], inventory, ["src/a.ts"]);
  assert.deepEqual(decision.accepted, ["src/b.ts"]);
});
