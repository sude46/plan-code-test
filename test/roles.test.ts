import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Plan } from "../src/protocol/schema.ts";
import { ScriptedCoder, ScriptedPlanner } from "../src/roles/scripted.ts";
import { createCommandTester } from "../src/roles/tester.ts";

const plan: Plan = {
  steps: [{ id: "step-1", kind: "feature", title: "修", files: ["src/a.ts"], intent: "修", estNewLines: 10 }],
  constraints: [],
  assumptions: [],
};

const inventory = {
  files: [{ path: "src/a.ts", lines: 1, symbols: ["a"], references: [], signatures: [], testPatterns: [] }],
  truncated: false,
  testFiles: ["test/a.test.ts"],
  testFileCount: 1,
  hasTests: true,
  buildConfigs: [],
  schemas: [],
  verifyCandidates: ["npm test"],
  totals: { files: 1, scanned: 1, tokensEstimate: 0 },
};

test("ScriptedPlanner：按队列顺序返回，并校验 schema", async () => {
  const planner = new ScriptedPlanner([plan]);
  const first = await planner.plan({ task: "t", repoPath: "/r", inventory });
  assert.deepEqual(first, plan);

  await assert.rejects(
    () => planner.plan({ task: "t", repoPath: "/r", inventory }),
    /ScriptedPlanner 已无输出/,
  );
});

test("ScriptedPlanner：函数形式能拿到输入", async () => {
  const planner = new ScriptedPlanner((input) => ({
    ...plan,
    steps: [{ ...plan.steps[0]!, title: `为「${input.task}」修的步` }],
  }));
  const result = await planner.plan({ task: "溢出", repoPath: "/r", inventory });
  assert.equal(result.steps[0]?.title, "为「溢出」修的步");
});

test("ScriptedPlanner：脚本输出不合 schema 时立刻报错（不静默降级）", async () => {
  const bad = { steps: [{ id: "x" }] } as unknown as Plan;
  const planner = new ScriptedPlanner([bad]);
  await assert.rejects(() => planner.plan({ task: "t", repoPath: "/r", inventory }), /schema|invalid/i);
});

test("ScriptedCoder：按 step id 取输出，返回 CodeResult", async () => {
  const coder = new ScriptedCoder({
    "step-1": [{ edits: [{ path: "src/a.ts", op: "replace", oldText: "1", newText: "2", reason: "改" }] }],
  });
  const result = await coder.code({
    task: "t",
    repoPath: "/r",
    step: plan.steps[0]!,
    constraints: [],
    attempt: 1,
  });
  assert.equal(result.edits.length, 1);

  await assert.rejects(
    () =>
      coder.code({ task: "t", repoPath: "/r", step: plan.steps[0]!, constraints: [], attempt: 2 }),
    /已无输出/,
  );
});

test("createCommandTester：跑真实命令并返回 VerifyResult", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pct-tester-"));
  try {
    await writeFile(join(dir, "run.mjs"), "process.exit(0)\n", "utf8");
    const tester = createCommandTester();
    const result = await tester.verify({
      repoPath: dir,
      command: "node run.mjs",
      allowedCommands: ["node run.mjs"],
      timeoutMs: 5000,
    });
    assert.equal(result.passed, true);
    assert.equal(result.exitCode, 0);

    await assert.rejects(
      () =>
        tester.verify({
          repoPath: dir,
          command: "node -e 'process.exit(1)'",
          allowedCommands: ["node run.mjs"],
          timeoutMs: 5000,
        }),
      /白名单/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
