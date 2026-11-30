import test from "node:test";
import assert from "node:assert/strict";

import { validateStepFiles } from "../src/graph/plan-guard.ts";
import type { PlanStep } from "../src/protocol/schema.ts";

const INVENTORY = [
  "src/math.ts",
  "test/add.test.ts",
  "backend/src/test/java/com/creator/video/FollowIntegrationTest.java",
  "backend/src/main/java/com/creator/video/domain/FollowRepository.java",
  "backend/src/main/resources/db/migration/V1__init.sql",
];
const TESTS = INVENTORY.filter((path) => path.includes("/test/") || path.startsWith("test/"));

function step(kind: PlanStep["kind"], files: string[]): PlanStep {
  return { id: "s", kind, title: "t", files, intent: "i", estNewLines: 10 };
}

test("plan_guard：feature 可在已有包下新建源码/迁移", () => {
  assert.deepEqual(validateStepFiles(step("feature", ["src/new.ts"]), INVENTORY, TESTS), {
    ok: true,
  });
  assert.deepEqual(
    validateStepFiles(
      step("feature", ["backend/src/main/resources/db/migration/V37__msg.sql"]),
      INVENTORY,
      TESTS,
    ),
    { ok: true },
  );
  assert.deepEqual(
    validateStepFiles(
      step("feature", ["backend/src/main/java/com/creator/video/domain/DirectMessage.java"]),
      INVENTORY,
      TESTS,
    ),
    { ok: true },
  );
});

test("plan_guard：feature 不允许父目录都不存在的新文件", () => {
  const check = validateStepFiles(step("feature", ["ghost/ghost.ts"]), INVENTORY, TESTS);
  assert.equal(check.ok, false);
});

test("plan_guard：feature 仍然不能新建测试文件", () => {
  const check = validateStepFiles(step("feature", ["test/new.test.ts"]), INVENTORY, TESTS);
  assert.equal(check.ok, false);
});

test("plan_guard：bootstrap 允许已有测试根下新建包，拒绝无关路径", () => {
  assert.deepEqual(
    validateStepFiles(
      step("bootstrap", ["test/newpkg/new.test.ts"]),
      INVENTORY,
      TESTS,
    ),
    { ok: true },
  );
  assert.deepEqual(
    validateStepFiles(
      step("bootstrap", [
        "backend/src/test/java/com/creator/message/DirectMessageIntegrationTest.java",
      ]),
      INVENTORY,
      TESTS,
    ),
    { ok: true },
  );
  const bad = validateStepFiles(
    step("bootstrap", ["message/DirectMessageIntegrationTest.java"]),
    INVENTORY,
    TESTS,
  );
  assert.equal(bad.ok, false);
});
