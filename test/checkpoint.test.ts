import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import type { Config } from "../src/config.ts";
import { CheckpointError, readCheckpoint } from "../src/graph/checkpoint.ts";
import { runTask } from "../src/graph/orchestrator.ts";
import { readEvents } from "../src/log/events.ts";
import { ScriptedCoder, ScriptedPlanner } from "../src/roles/scripted.ts";
import { createCommandTester } from "../src/roles/tester.ts";
import type { Planner } from "../src/roles/types.ts";
import type { Plan } from "../src/protocol/schema.ts";

const exec = promisify(execFile);

const gitEnv = {
  GIT_AUTHOR_NAME: "tester",
  GIT_AUTHOR_EMAIL: "t@example.test",
  GIT_COMMITTER_NAME: "tester",
  GIT_COMMITTER_EMAIL: "t@example.test",
  GIT_CONFIG_NOSYSTEM: "1",
  HOME: "/tmp",
};

async function git(cwd: string, ...args: string[]): Promise<void> {
  await exec("git", args, { cwd, env: { ...process.env, ...gitEnv } });
}

const BUGGY_MATH = "export const add = (a: number, b: number): number => a - b;\n";
const MATH_TEST = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { add } from "../src/math.ts";',
  "",
  'test("add 2 + 3", () => {',
  "  assert.equal(add(2, 3), 5);",
  "});",
  "",
].join("\n");

async function withFixture(
  fn: (paths: { repo: string; root: string }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "pct-checkpoint-"));
  const repo = join(root, "repo");
  try {
    await mkdir(join(repo, "src"), { recursive: true });
    await mkdir(join(repo, "test"), { recursive: true });
    await writeFile(join(repo, "src", "math.ts"), BUGGY_MATH);
    await writeFile(join(repo, "test", "add.test.ts"), MATH_TEST);
    await git(repo, "init", "-b", "main");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-m", "baseline");
    await fn({ repo, root });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function configFor(root: string): Config {
  return {
    models: {
      planner: { baseURL: "https://example.test/v1", model: "fake", apiKeyEnv: "FAKE_KEY" },
      coder: { baseURL: "https://example.test/v1", model: "fake", apiKeyEnv: "FAKE_KEY" },
      tester: { model: null },
    },
    limits: {
      maxAttemptsPerStep: 2,
      maxReplans: 1,
      budgetTokens: 32000,
      maxSteps: 8,
      timeoutMs: 60000,
      maxEditCharsPerCall: 8000,
      maxModelCalls: 60,
      maxCostPerRun: 5,
      maxSelfChecks: 2,
    },
    verify: { command: "node --test test/add.test.ts", timeoutMs: 30000 },
    runsDir: join(root, "runs"),
    selfCheck: false,
  };
}

const TWO_STEP_PLAN: Plan = {
  steps: [
    {
      id: "step-1",
      kind: "feature",
      title: "先加注释",
      files: ["src/math.ts"],
      intent: "只加注释，保持现有 bug",
      estNewLines: 3,
    },
    {
      id: "step-2",
      kind: "feature",
      title: "修加法",
      files: ["src/math.ts"],
      intent: "把减号改成加号",
      estNewLines: 3,
    },
  ],
  constraints: [],
  assumptions: [],
};

const neverCalledPlanner: Planner = {
  plan: async () => {
    throw new Error("resume 不应重新规划");
  },
};

test("resume：从失败步骤继续，不重跑已完成步骤，日志 seq 连续", async () => {
  await withFixture(async ({ repo, root }) => {
    const first = await runTask({
      task: "修复 add",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root),
      planner: new ScriptedPlanner([TWO_STEP_PLAN]),
      coder: new ScriptedCoder({
        "step-1": [
          {
            edits: [
              {
                path: "src/math.ts",
                op: "replace",
                oldText: "export const add",
                newText: "// step-1\nexport const add",
                reason: "注释",
              },
            ],
          },
        ],
        // step-2 没有输出：ScriptedCoder 抛错，两次 attempt 后 run 失败。
        "step-2": [],
      }),
      tester: createCommandTester(),
    });

    assert.equal(first.verdict, "fail");
    assert.equal(first.terminatedReason, "SCHEMA_VIOLATION");

    const checkpointAfterFailure = await readCheckpoint(join(root, "runs", first.runId));
    assert.equal(checkpointAfterFailure.status, "failed");
    assert.equal(checkpointAfterFailure.cursor, 1);
    assert.deepEqual(
      checkpointAfterFailure.completedSteps.map((step) => step.id),
      ["step-1"],
    );

    const second = await runTask({
      task: "修复 add",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root),
      resumeRunId: first.runId,
      planner: neverCalledPlanner,
      coder: new ScriptedCoder({
        "step-2": [
          {
            edits: [
              {
                path: "src/math.ts",
                op: "replace",
                oldText: "a - b",
                newText: "a + b",
                reason: "修",
              },
            ],
          },
        ],
      }),
      tester: createCommandTester(),
    });

    assert.equal(second.verdict, "pass");
    assert.equal(second.runId, first.runId);
    assert.equal(second.workPath, first.workPath);
    assert.equal(
      await readFile(join(second.workPath, "src", "math.ts"), "utf8"),
      "// step-1\nexport const add = (a: number, b: number): number => a + b;\n",
    );

    const events = await readEvents(second.runPath);
    assert.deepEqual(
      events.map((event) => event.seq),
      events.map((_, index) => index + 1),
    );
    const resumedAt = events.findIndex((event) => event.type === "run_resumed");
    assert.ok(resumedAt >= 0, "应记录 run_resumed");
    const resumedEvents = events.slice(resumedAt);
    assert.ok(
      !resumedEvents.some(
        (event) => event.type === "step_started" && event.data.stepId === "step-1",
      ),
      "已完成的 step-1 不应重跑",
    );
    assert.ok(
      resumedEvents.some(
        (event) => event.type === "step_started" && event.data.stepId === "step-2",
      ),
      "应从 step-2 继续",
    );

    const checkpointAfterResume = await readCheckpoint(join(root, "runs", first.runId));
    assert.equal(checkpointAfterResume.status, "done");
    assert.equal(checkpointAfterResume.terminatedReason, null);
  });
});

test("resume：已完成的 run 拒绝续跑", async () => {
  await withFixture(async ({ repo, root }) => {
    const plan: Plan = {
      steps: [
        {
          id: "fix",
          kind: "feature",
          title: "修加法",
          files: ["src/math.ts"],
          intent: "把减号改成加号",
          estNewLines: 3,
        },
        { id: "verify", kind: "verify", title: "验收", files: [], intent: "跑验收", estNewLines: 0 },
      ],
      constraints: [],
      assumptions: [],
    };

    const done = await runTask({
      task: "修复 add",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root),
      planner: new ScriptedPlanner([plan]),
      coder: new ScriptedCoder({
        fix: [
          {
            edits: [
              { path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a + b", reason: "修" },
            ],
          },
        ],
      }),
      tester: createCommandTester(),
    });
    assert.equal(done.verdict, "pass");

    await assert.rejects(
      () =>
        runTask({
          task: "修复 add",
          repoPath: repo,
          mode: "isolated",
          config: configFor(root),
          resumeRunId: done.runId,
          planner: neverCalledPlanner,
          coder: new ScriptedCoder({}),
          tester: createCommandTester(),
        }),
      (error: unknown) => error instanceof CheckpointError && error.code === "CHECKPOINT_DONE",
    );
  });
});

test("resume：找不到 checkpoint 时明确报错", async () => {
  await withFixture(async ({ repo, root }) => {
    await assert.rejects(
      () =>
        runTask({
          task: "修复 add",
          repoPath: repo,
          mode: "isolated",
          config: configFor(root),
          resumeRunId: "20990101-000000-ffffff",
          planner: neverCalledPlanner,
          coder: new ScriptedCoder({}),
          tester: createCommandTester(),
        }),
      (error: unknown) =>
        error instanceof CheckpointError && error.code === "CHECKPOINT_NOT_FOUND",
    );
  });
});
