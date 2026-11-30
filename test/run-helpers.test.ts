import test from "node:test";
import assert from "node:assert/strict";

import { addedTestObserved } from "../src/graph/run-helpers.ts";
import type { VerifyResult } from "../src/protocol/schema.ts";

function result(partial: Partial<VerifyResult>): VerifyResult {
  return {
    command: "pytest",
    exitCode: 1,
    passed: false,
    failures: [],
    durationMs: 1,
    ...partial,
  };
}

test("addedTestObserved：输出里有新增测试路径或文件名 → 有效", () => {
  assert.equal(
    addedTestObserved(result({ output: "FAILED tests/unit/test_x.py::test_a" }), [
      "tests/unit/test_x.py",
    ]),
    true,
  );
  assert.equal(
    addedTestObserved(result({ output: "not ok 1 - test/probe.test.ts" }), [
      "test/probe.test.ts",
    ]),
    true,
  );
});

test("addedTestObserved：失败列表里的 test 字段也算", () => {
  assert.equal(
    addedTestObserved(
      result({ failures: [{ test: "tests/unit/test_x.py::test_a", message: "" }] }),
      ["tests/unit/test_x.py"],
    ),
    true,
  );
});

test("addedTestObserved：exit 4/空输出/只跑了别的目录 → 无效", () => {
  assert.equal(addedTestObserved(result({ exitCode: 4, output: "" }), ["tests/unit/test_x.py"]), false);
  assert.equal(
    addedTestObserved(result({ output: "45 passed, 2 deselected" }), ["tests/unit/test_x.py"]),
    false,
  );
  assert.equal(
    addedTestObserved(result({ output: "tests/integration/test_a.py failed" }), [
      "tests/unit/test_x.py",
    ]),
    false,
  );
});
