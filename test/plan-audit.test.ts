import test from "node:test";
import assert from "node:assert/strict";

import { auditPlan } from "../src/graph/plan-audit.ts";
import type { Plan } from "../src/protocol/schema.ts";

const feature = (id: string, files: string[]) => ({
  id,
  kind: "feature" as const,
  title: id,
  files,
  intent: id,
  estNewLines: 10,
});

const bootstrap = (id: string, files: string[]) => ({
  id,
  kind: "bootstrap" as const,
  title: id,
  files,
  intent: id,
  estNewLines: 10,
});

test("plan audit：只有 feature 时标记 verificationGap", () => {
  const plan: Pick<Plan, "steps"> = {
    steps: [feature("f1", ["src/a.ts"]), feature("f2", ["src/a.ts", "src/b.ts"])],
  };
  const audit = auditPlan(plan, ["test/a.test.ts", "test/b.test.ts"]);
  assert.equal(audit.hasBootstrap, false);
  assert.deepEqual(audit.featureFiles, ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(audit.bootstrapFiles, []);
  assert.equal(audit.existingTestFiles, 2);
  assert.equal(audit.verificationGap, true);
});

test("plan audit：bootstrap 覆盖后不再标记 gap", () => {
  const plan: Pick<Plan, "steps"> = {
    steps: [
      feature("f1", ["src/a.ts"]),
      bootstrap("b1", ["test/a.test.ts"]),
      bootstrap("b2", ["test/a.test.ts", "test/b.test.ts"]),
    ],
  };
  const audit = auditPlan(plan, []);
  assert.equal(audit.hasBootstrap, true);
  assert.deepEqual(audit.bootstrapFiles, ["test/a.test.ts", "test/b.test.ts"]);
  assert.equal(audit.verificationGap, false);
});

test("plan audit：纯 generate/verify 不算行为缺口", () => {
  const plan: Pick<Plan, "steps"> = {
    steps: [
      {
        id: "gen",
        kind: "generate",
        title: "gen",
        files: [],
        intent: "gen",
        estNewLines: 0,
        command: ["python", "x.py"],
        outputs: ["data/x"],
      },
      { id: "v", kind: "verify", title: "v", files: [], intent: "v", estNewLines: 0 },
    ],
  };
  const audit = auditPlan(plan, []);
  assert.equal(audit.featureFiles.length, 0);
  assert.equal(audit.verificationGap, false);
});
