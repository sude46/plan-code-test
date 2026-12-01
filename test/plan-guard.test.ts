import test from "node:test";
import assert from "node:assert/strict";

import { validatePlanFiles, validateStepFiles } from "../src/graph/plan-guard.ts";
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

test("plan_guard：新增 api/v1 router 必须包含 main.py 注册步骤", () => {
  const inventory = ["backend/main.py", "backend/api/v1/transactions.py"];
  const unregistered = {
    steps: [step("feature", ["backend/api/v1/transfers.py"])],
  };
  const noMain = validatePlanFiles(unregistered, inventory, []);
  assert.equal(noMain.ok, false);
  assert.match(noMain.ok ? "" : noMain.reason, /main\.py/u);

  const registered = {
    steps: [
      step("feature", ["backend/api/v1/transfers.py"]),
      step("feature", ["backend/main.py"]),
    ],
  };
  assert.deepEqual(validatePlanFiles(registered, inventory, []), { ok: true });
});

test("plan_guard：alembic 仓库新增 models/*.py 必须包含迁移", () => {
  const inventory = [
    "backend/alembic.ini",
    "backend/alembic/versions/0001_init.py",
    "backend/models/user.py",
  ];
  const noMigration = {
    steps: [step("feature", ["backend/models/transfer.py"])],
  };
  const missing = validatePlanFiles(noMigration, inventory, []);
  assert.equal(missing.ok, false);
  assert.match(missing.ok ? "" : missing.reason, /迁移|alembic/u);

  const withMigration = {
    steps: [
      step("feature", ["backend/models/transfer.py"]),
      step("feature", ["backend/alembic/versions/0002_transfer.py"]),
    ],
  };
  assert.deepEqual(validatePlanFiles(withMigration, inventory, []), { ok: true });

  // 没有 alembic 的仓库不触发这条规则。
  const noAlembicInventory = ["backend/models/user.py", "backend/app.py"];
  assert.deepEqual(
    validatePlanFiles(
      { steps: [step("feature", ["backend/models/transfer.py"])] },
      noAlembicInventory,
      [],
    ),
    { ok: true },
  );
});

test("plan_guard：verify 必须是一整条命令，不能拆成 token 数组", () => {
  const malformed = step("feature", ["src/math.ts"]);
  malformed.verify = ["env", "JWT_SECRET=x", "-m", "pytest", "-q"];
  const check = validateStepFiles(malformed, INVENTORY, TESTS);
  assert.equal(check.ok, false);
  assert.match(check.ok ? "" : check.reason, /完整命令/u);

  const singleToken = step("feature", ["src/math.ts"]);
  singleToken.verify = ["-q"];
  assert.equal(validateStepFiles(singleToken, INVENTORY, TESTS).ok, false);

  const fullCommand = step("feature", ["src/math.ts"]);
  fullCommand.verify = ["JWT_SECRET=x python3 -m pytest -q tests"];
  assert.deepEqual(validateStepFiles(fullCommand, INVENTORY, TESTS), { ok: true });
});

test("plan_guard：已在 inventory 的 router 不再要求 main.py", () => {
  const inventory = ["backend/main.py", "backend/api/v1/audit_logs.py"];
  const plan = {
    steps: [
      step("feature", ["backend/api/v1/audit_logs.py"]),
      step("feature", ["backend/api/v1/audit_logs.py"]),
    ],
  };
  assert.deepEqual(validatePlanFiles(plan, inventory, []), { ok: true });
});

test("plan_guard：bootstrap 允许根目录测试文件（Go 扁平布局）", () => {
  const inventory = ["flag.go", "flag_test.go"];
  const bootstrap = step("bootstrap", ["short_flag_dash_value_test.go"]);
  assert.deepEqual(
    validateStepFiles(bootstrap, inventory, ["flag_test.go"]),
    { ok: true },
  );
});

test("plan_guard：契约同名不同定义拒绝；consumer 不能早于 provider", () => {
  const first = {
    ...step("feature", ["src/math.ts"]),
    provides: [{ name: "add", definition: "(a: number, b: number) => number" }],
  };
  const conflicting = {
    ...step("feature", ["src/math.ts"]),
    provides: [{ name: "add", definition: "(a: number, b: number) => string" }],
  };
  const conflict = validatePlanFiles({ steps: [first, conflicting] }, INVENTORY, TESTS);
  assert.equal(conflict.ok, false);
  assert.match(conflict.ok ? "" : conflict.reason, /定义冲突/u);

  const consumer = {
    ...step("feature", ["src/math.ts"]),
    consumes: ["later"],
  };
  const provider = {
    ...step("feature", ["src/math.ts"]),
    provides: [{ name: "later", definition: "later()" }],
  };
  const early = validatePlanFiles({ steps: [consumer, provider] }, INVENTORY, TESTS);
  assert.equal(early.ok, false);
  assert.match(early.ok ? "" : early.reason, /更晚/u);
  assert.deepEqual(validatePlanFiles({ steps: [provider, consumer] }, INVENTORY, TESTS), {
    ok: true,
  });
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
