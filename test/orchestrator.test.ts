import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import type { Config } from "../src/config.ts";
import { runTask } from "../src/graph/orchestrator.ts";
import { readEvents } from "../src/log/events.ts";
import { ScriptedCoder, ScriptedDebugger, ScriptedPlanner, ScriptedReviewer } from "../src/roles/scripted.ts";
import { recordUsage } from "../src/roles/usage.ts";
import { createCommandTester } from "../src/roles/tester.ts";
import type { Coder, CoderInput, CoderSession, PlannerInput, Tester } from "../src/roles/types.ts";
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
const GOOD_MATH = "export const add = (a: number, b: number): number => a + b;\n";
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
  const root = await mkdtemp(join(tmpdir(), "pct-orch-"));
  const repo = join(root, "repo");
  try {
    await mkdir(join(repo, "src"), { recursive: true });
    await mkdir(join(repo, "test"), { recursive: true });
    await writeFile(join(repo, "src", "math.ts"), BUGGY_MATH);
    await writeFile(join(repo, "src", "b.ts"), "export const b = 1;\n");
    await writeFile(join(repo, "test", "add.test.ts"), MATH_TEST);
    await git(repo, "init", "-b", "main");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-m", "baseline");
    await fn({ repo, root });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function withRelevanceFixture(
  fn: (paths: { repo: string; root: string }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "pct-rank-"));
  const repo = join(root, "repo");
  try {
    await mkdir(join(repo, "aaa"), { recursive: true });
    await mkdir(join(repo, "aaa", "docs"), { recursive: true });
    await mkdir(join(repo, "src", "widget"), { recursive: true });
    // 字母序靠前的文档噪声：超过 maxScannedFiles，旧实现会漏扫后面的测试。
    for (let index = 0; index < 420; index += 1) {
      await writeFile(
        join(repo, "aaa", "docs", `noise${String(index).padStart(3, "0")}.md`),
        `# noise ${index}\n`,
      );
    }
    for (let index = 0; index < 30; index += 1) {
      const name = `dummy${String(index).padStart(2, "0")}`;
      await writeFile(join(repo, "aaa", `${name}.ts`), `export const ${name} = ${index};\n`);
    }
    for (let index = 0; index < 25; index += 1) {
      const name = `noise${String(index).padStart(2, "0")}`;
      await writeFile(
        join(repo, "aaa", `${name}.test.ts`),
        `import test from "node:test";\ntest("${name}", () => {});\n`,
      );
    }
    await writeFile(
      join(repo, "src", "widget", "WidgetService.ts"),
      "// 返回值必须是 2\nexport const widgetValue = (): number => 1;\n",
    );
    await writeFile(
      join(repo, "src", "widget", "WidgetCaller.ts"),
      '// 调用返回值\nimport { widgetValue } from "./WidgetService.ts";\nexport const callWidget = (): number => widgetValue();\n',
    );
    await writeFile(
      join(repo, "src", "widget", "WidgetService.test.ts"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        '// 返回值必须是 2',
        'import { widgetValue } from "./WidgetService.ts";',
        'test("widget value", () => { assert.equal(widgetValue(), 2); });',
        "",
      ].join("\n"),
    );
    await git(repo, "init", "-b", "main");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-m", "baseline");
    await fn({ repo, root });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function configFor(
  root: string,
  overrides: Partial<Config["limits"]> = {},
  verifyCommand = "node --test test/add.test.ts",
): Config {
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
      ...overrides,
    },
    verify: { command: verifyCommand, timeoutMs: 30000 },
    runsDir: join(root, "runs"),
    selfCheck: false,
  };
}

const PLAN: Plan = {
  steps: [
    { id: "step-1", kind: "feature", title: "修复 add", files: ["src/math.ts"], intent: "让 add 返回和", estNewLines: 10 },
  ],
  constraints: [],
  assumptions: [],
};

test("orchestrator：第一次改错 → 测试失败 → 回滚重试 → 第二次通过", async () => {
  await withFixture(async ({ repo, root }) => {
    const config = configFor(root);
    const coder = new ScriptedCoder({
      "step-1": [
        {
          edits: [
            {
              path: "src/math.ts",
              op: "replace",
              oldText: "a - b",
              newText: "a * b",
              reason: "第一次改错",
            },
          ],
        },
        {
          edits: [
            {
              path: "src/math.ts",
              op: "replace",
              oldText: "a * b",
              newText: "a + b",
              reason: "第二次在保留的改动上修",
            },
          ],
        },
      ],
    });

    const result = await runTask({
      task: "add 2 + 3 应该等于 5",
      repoPath: repo,
      mode: "isolated",
      config,
      planner: new ScriptedPlanner([PLAN]),
      coder,
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    assert.equal(result.attempts, 2);
    assert.equal(await readFile(join(result.workPath, "src", "math.ts"), "utf8"), GOOD_MATH);
    // 原仓库不受影响
    assert.equal(await readFile(join(repo, "src", "math.ts"), "utf8"), BUGGY_MATH);

    const events = await readEvents(result.runPath);
    const types = events.map((event) => event.type);
    assert.ok(types.includes("retry"), "应记录 retry 事件");
    const testRuns = events.filter((event) => event.type === "test_run");
    assert.equal(testRuns.length, 2);
    assert.equal(testRuns[0]?.data.passed, false);
    assert.equal(testRuns[1]?.data.passed, true);
    const finished = events.at(-1);
    assert.equal(finished?.type, "run_finished");
    assert.equal(finished?.data.verdict, "pass");
  });
});

test("debugger：失败后定位可疑文件并自动授权", async () => {
  await withFixture(async ({ repo, root }) => {
    const plan: Plan = {
      steps: [
        {
          id: "fix",
          kind: "feature",
          title: "修 add",
          files: ["src/b.ts"],
          intent: "让测试通过",
          estNewLines: 5,
        },
      ],
      constraints: [],
      assumptions: [],
    };

    const result = await runTask({
      task: "修复 add",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root),
      planner: new ScriptedPlanner([plan]),
      coder: new ScriptedCoder({
        fix: [
          {
            edits: [
              {
                path: "src/b.ts",
                op: "replace",
                oldText: "export const b = 1;",
                newText: "export const b = 2;",
                reason: "先改错文件",
              },
            ],
          },
          {
            edits: [
              {
                path: "src/math.ts",
                op: "replace",
                oldText: "a - b",
                newText: "a + b",
                reason: "按诊断修",
              },
            ],
          },
        ],
      }),
      debugger: new ScriptedDebugger([
        { suspectFiles: ["src/math.ts"], reasoning: "测试失败指向 math.ts" },
      ]),
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    const events = await readEvents(result.runPath);
    assert.ok(events.some((event) => event.type === "diagnose"));
    const authorize = events.find(
      (event) => event.type === "authorize" && event.data.source === "diagnose",
    );
    assert.deepEqual(authorize?.data.accepted, ["src/math.ts"]);
    assert.equal(await readFile(join(result.workPath, "src", "math.ts"), "utf8"), GOOD_MATH);
  });
});

test("re-bootstrap：只针对本次新增的错测试，重写后重新红-绿", async () => {
  await withFixture(async ({ repo, root }) => {
    const wrongTest = [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { add } from "../src/math.ts";',
      "",
      'test("wrong expectation", () => {',
      "  assert.equal(add(2, 3), 6);",
      "});",
      "",
    ].join("\n");

    const plan: Plan = {
      steps: [
        {
          id: "boot",
          kind: "bootstrap",
          title: "补测试",
          files: ["test/extra.test.ts"],
          intent: "覆盖 add 行为",
          estNewLines: 10,
        },
        {
          id: "fix",
          kind: "feature",
          title: "修 add",
          files: ["src/math.ts"],
          intent: "让 add 正确",
          estNewLines: 5,
        },
      ],
      constraints: [],
      assumptions: [],
    };

    const result = await runTask({
      task: "修复 add",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, {}, "node --test test/add.test.ts test/extra.test.ts"),
      planner: new ScriptedPlanner([plan]),
      coder: new ScriptedCoder({
        boot: [
          {
            edits: [
              {
                path: "test/extra.test.ts",
                op: "create",
                newText: wrongTest,
                reason: "先写错断言",
              },
            ],
          },
        ],
        fix: [
          {
            edits: [
              { path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a + b", reason: "修" },
            ],
          },
          {
            edits: [
              {
                path: "test/extra.test.ts",
                op: "replace",
                oldText: "add(2, 3), 6",
                newText: "add(2, 3), 5",
                reason: "修正自己写错的测试",
              },
            ],
          },
        ],
      }),
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    const events = await readEvents(result.runPath);
    assert.ok(events.some((event) => event.type === "rebootstrap"));
    assert.match(
      await readFile(join(result.workPath, "test", "extra.test.ts"), "utf8"),
      /add\(2, 3\), 5/u,
    );
    // 已有测试文件不能被改写
    assert.equal(await readFile(join(result.workPath, "test", "add.test.ts"), "utf8"), MATH_TEST);
  });
});

test("no-progress：同一组测试连续失败 5 次就停止", async () => {
  await withFixture(async ({ repo, root }) => {
    class StuckCoder implements Coder {
      private turn = 0;
      async code(): Promise<never> {
        throw new Error("session 存在时不应调用 code()");
      }
      session(): CoderSession {
        return {
          next: async () => {
            this.turn += 1;
            const edit =
              this.turn % 2 === 1
                ? { oldText: "a - b", newText: "a * b" }
                : { oldText: "a * b", newText: "a - b" };
            return {
              edits: [{ path: "src/math.ts", op: "replace", ...edit, reason: "反复改错" }],
              done: false,
            };
          },
        };
      }
    }

    const plan: Plan = {
      steps: [
        {
          id: "fix",
          kind: "feature",
          title: "修 add",
          files: ["src/math.ts"],
          intent: "让测试通过",
          estNewLines: 5,
        },
      ],
      constraints: [],
      assumptions: [],
    };

    const result = await runTask({
      task: "修复 add",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, { maxReplans: 0, maxSelfChecks: 5 }),
      planner: new ScriptedPlanner([plan]),
      coder: new StuckCoder(),
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "fail");
    assert.equal(result.terminatedReason, "NO_PROGRESS");
    const events = await readEvents(result.runPath);
    assert.ok(events.some((event) => event.type === "no_progress"));
  });
});

test("reviewer：测试审查发现问题后重写一次 bootstrap", async () => {
  await withFixture(async ({ repo, root }) => {
    const firstTest = [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { add } from "../src/math.ts";',
      "",
      'test("first extra", () => {',
      "  assert.equal(add(2, 3), 5);",
      "});",
      "",
    ].join("\n");

    const plan: Plan = {
      steps: [
        {
          id: "boot",
          kind: "bootstrap",
          title: "补测试",
          files: ["test/extra.test.ts"],
          intent: "覆盖 add 行为",
          estNewLines: 10,
        },
        {
          id: "fix",
          kind: "feature",
          title: "修 add",
          files: ["src/math.ts"],
          intent: "让 add 正确",
          estNewLines: 5,
        },
      ],
      constraints: [],
      assumptions: [],
    };

    const result = await runTask({
      task: "修复 add",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, {}, "node --test test/add.test.ts test/extra.test.ts"),
      planner: new ScriptedPlanner([plan]),
      coder: new ScriptedCoder({
        boot: [
          {
            edits: [
              {
                path: "test/extra.test.ts",
                op: "create",
                newText: firstTest,
                reason: "第一版测试",
              },
            ],
          },
          {
            edits: [
              {
                path: "test/extra.test.ts",
                op: "replace",
                oldText: "first extra",
                newText: "second extra",
                reason: "按审查修正测试",
              },
            ],
          },
        ],
        fix: [
          {
            edits: [
              { path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a + b", reason: "修" },
            ],
          },
        ],
      }),
      reviewer: new ScriptedReviewer([
        { issues: [], missingCoverage: ["需要覆盖重复导入不重复记账"] },
      ]),
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    const events = await readEvents(result.runPath);
    const review = events.find((event) => event.type === "test_review");
    assert.ok(review);
    assert.deepEqual(review?.data.issues, []);
    assert.deepEqual(review?.data.missingCoverage, ["需要覆盖重复导入不重复记账"]);
    assert.match(
      await readFile(join(result.workPath, "test", "extra.test.ts"), "utf8"),
      /second extra/u,
    );
  });
});

test("orchestrator：步内自检循环——第二轮带 observation 修复，attempts 不增加", async () => {
  await withFixture(async ({ repo, root }) => {
    // 只有出现 a + b 才通过；失败时向 stderr 输出原因，作为下一轮 observation。
    const selfCheckCommand =
      'node -e "const fs=require(\'fs\');const s=fs.readFileSync(\'src/math.ts\',\'utf8\');' +
      "if(!s.includes('a + b')){console.error('self-check failed: expected a + b, got '+s.trim());process.exit(1)}\"";
    const config = configFor(root, { selfCheckCommand, maxSelfChecks: 2 });

    class LoopingCoder implements Coder {
      readonly observations: Array<string | undefined> = [];
      readonly inputs: CoderInput[] = [];
      private turn = 0;

      async code(): Promise<never> {
        throw new Error("session 存在时不应调用 code()");
      }

      session(_input: CoderInput): CoderSession {
        return {
          next: async (input, observation) => {
            this.inputs.push(input);
            this.observations.push(observation);
            this.turn += 1;
            if (this.turn === 1) {
              return {
                edits: [
                  {
                    path: "src/math.ts",
                    op: "replace",
                    oldText: "a - b",
                    newText: "a * b",
                    reason: "第一轮改错",
                  },
                ],
                done: false,
              };
            }
            assert.ok(
              observation !== undefined && observation.length > 0,
              "第二轮必须收到非空 observation",
            );
            return {
              edits: [
                {
                  path: "src/math.ts",
                  op: "replace",
                  oldText: "a * b",
                  newText: "a + b",
                  reason: "按 observation 修正",
                },
              ],
              done: true,
            };
          },
        };
      }
    }

    const coder = new LoopingCoder();
    const result = await runTask({
      task: "add 2 + 3 应该等于 5",
      repoPath: repo,
      mode: "isolated",
      config,
      planner: new ScriptedPlanner([PLAN]),
      coder,
      debugger: new ScriptedDebugger([
        { suspectFiles: ["src/math.ts"], reasoning: "self-check points to math.ts" },
      ]),
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    assert.equal(result.attempts, 1, "两轮必须发生在同一个 codeNode 内，不能靠外层重试");
    assert.equal(coder.observations.length, 2);
    assert.equal(coder.observations[0], undefined);
    assert.ok((coder.observations[1]?.length ?? 0) > 0, "第二轮 observation 非空");
    assert.match(coder.observations[1] ?? "", /失败定位|self-check points to math\.ts/u);
    assert.ok(coder.inputs.every((input) => input.step.id === "step-1"));
    assert.equal(await readFile(join(result.workPath, "src", "math.ts"), "utf8"), GOOD_MATH);

    const events = await readEvents(result.runPath);
    const selfChecks = events.filter((event) => event.type === "self_check");
    assert.equal(selfChecks.length, 2);
    assert.equal(selfChecks[0]?.data.passed, false);
    assert.equal(selfChecks[1]?.data.passed, true);

    const continues = events.filter((event) => event.type === "self_check_continue");
    assert.equal(continues.length, 1);
    assert.equal(continues[0]?.data.turn, 1);
    assert.equal(continues[0]?.data.sessionExists, true);
    assert.ok(Number(continues[0]?.data.observationLength) > 0);
    assert.ok(events.some((event) => event.type === "diagnose"));
  });
});

test("A：inventory 与 coder 使用同一份按任务关键词排序的文件列表", async () => {
  await withRelevanceFixture(async ({ repo, root }) => {
    const seen: { planner?: string[]; testFiles?: string[]; coder?: string[] } = {};
    const plan: Plan = {
      steps: [
        {
          id: "widget",
          kind: "feature",
          title: "修复返回值",
          files: ["src/widget/WidgetService.ts"],
          intent: "让返回值变成 2",
          estNewLines: 10,
        },
      ],
      constraints: [],
      assumptions: [],
    };

    const planner = new ScriptedPlanner((input) => {
      seen.planner = input.inventory.files.map((file) => file.path);
      seen.testFiles = [...input.inventory.testFiles];
      return plan;
    });
    const coder: Coder = {
      async code(input: CoderInput) {
        seen.coder = [...(input.repoFiles ?? [])];
        return {
          edits: [
            {
              path: "src/widget/WidgetService.ts",
              op: "replace",
              oldText: "=> 1",
              newText: "=> 2",
              reason: "fix",
            },
          ],
        };
      },
    };

    const result = await runTask({
      task: "修复返回值，测试期望 2",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, {}, "node --test src/widget/WidgetService.test.ts"),
      planner,
      coder,
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    const plannerPaths = seen.planner ?? [];
    const coderPaths = seen.coder ?? [];
    assert.ok(plannerPaths.length > 0, "planner 必须收到文件列表");
    assert.deepEqual(coderPaths, plannerPaths, "planner 与 coder 必须使用同一份列表");

    const top = plannerPaths.slice(0, 10);
    assert.ok(
      top.includes("src/widget/WidgetService.ts"),
      `相关生产文件必须靠前：${top.join(", ")}`,
    );
    assert.ok(
      top.includes("src/widget/WidgetService.test.ts"),
      `相关测试必须靠前：${top.join(", ")}`,
    );
    assert.ok(
      top.includes("src/widget/WidgetCaller.ts"),
      `references 调用方必须靠前：${top.join(", ")}`,
    );
    assert.ok(
      (seen.testFiles ?? []).indexOf("src/widget/WidgetService.test.ts") < 20,
      "相关测试必须出现在 planner 的测试清单前 20 条内",
    );
  });
});

const GHOST_PLAN: Plan = {
  steps: [
    {
      id: "ghost",
      kind: "feature",
      title: "猜错文件",
      files: ["ghost/ghost.ts"],
      intent: "写一个 inventory 里没有、父目录也不存在的文件",
      estNewLines: 10,
    },
  ],
  constraints: [],
  assumptions: [],
};

test("B：feature 文件不在 inventory → 进入 code 前立即 replan", async () => {
  await withFixture(async ({ repo, root }) => {
    const plannerInputs: PlannerInput[] = [];
    const planner = new ScriptedPlanner((input) => {
      plannerInputs.push(input);
      return plannerInputs.length === 1 ? GHOST_PLAN : PLAN;
    });
    const calls: string[] = [];
    const coder: Coder = {
      async code(input: CoderInput) {
        calls.push(input.step.id);
        return {
          edits: [
            {
              path: "src/math.ts",
              op: "replace",
              oldText: "a - b",
              newText: "a + b",
              reason: "fix",
            },
          ],
        };
      },
    };

    const result = await runTask({
      task: "add 2 + 3 应该等于 5",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, { maxReplans: 1 }),
      planner,
      coder,
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    assert.equal(result.replans, 0, "plan_guard 重试不应消耗内容 replan");
    assert.deepEqual(calls, ["step-1"], "坏计划不能进入 coder");
    assert.match(
      String(plannerInputs[1]?.failure?.summary ?? ""),
      /ghost\/ghost\.ts/,
      "重规划必须收到坏计划原因",
    );

    const events = await readEvents(result.runPath);
    assert.ok(
      events.some((event) => event.type === "schema_violation" && event.data.phase === "plan_guard"),
      "应记录 plan_guard 校验失败",
    );
    assert.ok(
      events.some(
        (event) =>
          event.type === "replan" &&
          event.data.free === true &&
          /ghost/.test(String(event.data.reason ?? "")),
      ),
      "应立即免费 replan",
    );
  });
});

const CACHE_PLAN: Plan = {
  steps: [
    { id: "one", kind: "feature", title: "第一步", files: ["src/math.ts"], intent: "改", estNewLines: 10 },
    { id: "two", kind: "feature", title: "第二步", files: ["src/math.ts"], intent: "再改", estNewLines: 10 },
    { id: "check", kind: "verify", title: "验收", files: [], intent: "跑", estNewLines: 0 },
  ],
  constraints: [],
  assumptions: [],
};

test("tool loop：read cache 跨 step 复用，写文件后失效", async () => {
  await withFixture(async ({ repo, root }) => {
    let firstCache: Map<string, string> | undefined;
    const coder: Coder = {
      async code(input: CoderInput) {
        if (input.step.id === "one") {
          firstCache = input.readCache;
          assert.ok(firstCache, "runtime 必须提供 run 级 readCache");
          firstCache.set("src/math.ts", "stale");
          return {
            edits: [
              { path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a * b", reason: "第一步" },
            ],
          };
        }
        assert.equal(input.readCache, firstCache, "跨 step 必须复用同一个 cache");
        assert.equal(input.readCache?.has("src/math.ts"), false, "写过的文件必须失效");
        return {
          edits: [
            { path: "src/math.ts", op: "replace", oldText: "a * b", newText: "a + b", reason: "第二步" },
          ],
        };
      },
    };

    const result = await runTask({
      task: "add 2 + 3 应该等于 5",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, {}, 'node -e "process.exit(0)"'),
      planner: new ScriptedPlanner([CACHE_PLAN]),
      coder,
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
  });
});

test("Repo Intelligence：coder 直接拿到 migration DDL 摘要", async () => {
  await withFixture(async ({ repo, root }) => {
    await mkdir(join(repo, "backend/src/main/resources/db/migration"), { recursive: true });
    await writeFile(
      join(repo, "backend/src/main/resources/db/migration/V17__notifications.sql"),
      [
        "CREATE TABLE notification (",
        "  id BIGINT NOT NULL,",
        "  user_id BIGINT NOT NULL,",
        "  type VARCHAR(16) NOT NULL,",
        "  created_at TIMESTAMP(6) NOT NULL",
        ");",
      ].join("\n"),
    );
    await git(repo, "add", "-A");
    await git(repo, "commit", "-m", "migration");

    let schemaIndex = "";
    const coder: Coder = {
      async code(input: CoderInput) {
        schemaIndex = input.schemaIndex ?? "";
        return {
          edits: [
            { path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a + b", reason: "fix" },
          ],
        };
      },
    };

    const result = await runTask({
      task: "add 2 + 3 应该等于 5",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root),
      planner: new ScriptedPlanner([PLAN]),
      coder,
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    assert.match(schemaIndex, /notification\(id, user_id, type, created_at\)/);
  });
});

test("coder tool loop：session 可以直接 apply_edit + run_check", async () => {
  await withFixture(async ({ repo, root }) => {
    let used = false;
    type ToolAccess = {
      coderTools?: {
        applyEdit(edit: {
          path: string;
          op: "replace";
          oldText: string;
          newText: string;
          reason: string;
        }): Promise<void>;
        runCheck(): Promise<{ passed: boolean }>;
        trace?(name: string, data: Record<string, unknown>): Promise<void>;
      };
    };
    const coder: Coder = {
      async code(): Promise<never> {
        throw new Error("session 存在时不应调用 code()");
      },
      session(input: CoderInput): CoderSession {
        return {
          next: async () => {
            const tools = (input as CoderInput & ToolAccess).coderTools;
            assert.ok(tools, "runtime 必须给 session 提供 coderTools");
            await tools.trace?.("test_tool", { ok: true });
            await tools.applyEdit({
              path: "src/math.ts",
              op: "replace",
              oldText: "a - b",
              newText: "a + b",
              reason: "tool edit",
            });
            const check = await tools.runCheck();
            assert.equal(check.passed, true);
            used = true;
            return { edits: [], done: true };
          },
        };
      },
    };

    const result = await runTask({
      task: "add 2 + 3 应该等于 5",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, { maxSelfChecks: 2 }),
      planner: new ScriptedPlanner([PLAN]),
      coder,
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    assert.equal(result.attempts, 1);
    assert.equal(used, true);
    const events = await readEvents(result.runPath);
    assert.ok(
      events.some(
        (event) => event.type === "self_check" && event.data.source === "coder_tool",
      ),
    );
    assert.ok(
      events.some((event) => event.type === "tool_call" && event.data.name === "test_tool"),
    );
  });
});

test("needMoreInfo：终止原因写入 run_finished.message", async () => {
  await withFixture(async ({ repo, root }) => {
    const result = await runTask({
      task: "add 2 + 3 应该等于 5",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, { maxReplans: 0 }),
      planner: new ScriptedPlanner([PLAN]),
      coder: new ScriptedCoder({
        "step-1": [{ edits: [], needMoreInfo: "缺少业务表结构说明" }],
      }),
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "fail");
    assert.equal(result.terminatedReason, "INFO_INSUFFICIENT");
    const events = await readEvents(result.runPath);
    const finished = events.at(-1);
    assert.equal(finished?.type, "run_finished");
    assert.match(String(finished?.data.message ?? ""), /缺少业务表结构说明/);
  });
});

const LONG_PLAN: Plan = {
  steps: Array.from({ length: 9 }, (_, index) => ({
    id: `long-${index + 1}`,
    kind: "verify" as const,
    title: `步骤 ${index + 1}`,
    files: [],
    intent: "占位",
    estNewLines: 0,
  })),
  constraints: [],
  assumptions: [],
};

test("plan：超过 maxSteps 先免费压缩一次，而不是直接 BUDGET_EXHAUSTED", async () => {
  await withFixture(async ({ repo, root }) => {
    const inputs: PlannerInput[] = [];
    const planner = new ScriptedPlanner((input) => {
      inputs.push(input);
      return inputs.length === 1 ? LONG_PLAN : PLAN;
    });

    const result = await runTask({
      task: "add 2 + 3 应该等于 5",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, { maxSteps: 8 }),
      planner,
      coder: new ScriptedCoder({
        "step-1": [
          {
            edits: [
              { path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a + b", reason: "fix" },
            ],
          },
        ],
      }),
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    assert.equal(result.replans, 0);
    assert.equal(inputs.length, 2);
    assert.equal(inputs[1]?.compaction, true);
    assert.equal(inputs[1]?.maxSteps, 8);

    const events = await readEvents(result.runPath);
    assert.ok(
      events.some(
        (event) =>
          event.type === "replan" &&
          event.data.free === true &&
          /maxSteps/.test(String(event.data.reason ?? "")),
      ),
    );
  });
});

const NEW_FILE_PLAN: Plan = {
  steps: [
    {
      id: "new",
      kind: "feature",
      title: "新增源码",
      files: ["src/new.ts"],
      intent: "在已有 src 包下新建文件",
      estNewLines: 10,
    },
  ],
  constraints: [],
  assumptions: [],
};

test("eval setup：输入在 isolated work 副本中可见", async () => {
  await withFixture(async ({ repo, root }) => {
    const setupDir = join(root, "setup");
    await mkdir(setupDir, { recursive: true });
    await writeFile(join(setupDir, "page.html"), "hello-pages");

    const result = await runTask({
      task: "add 2 + 3 应该等于 5",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, {}, 'node -e "process.exit(0)"'),
      planner: new ScriptedPlanner([PLAN]),
      coder: new ScriptedCoder({
        "step-1": [
          {
            edits: [
              { path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a + b", reason: "fix" },
            ],
          },
        ],
      }),
      tester: createCommandTester(),
      setup: [{ from: setupDir, to: "data/raw/pages" }],
    });

    assert.equal(result.verdict, "pass");
    assert.equal(
      await readFile(join(result.workPath, "data", "raw", "pages", "page.html"), "utf8"),
      "hello-pages",
    );
  });
});

test("generate：output_denied 的越界路径回传 planner 并修正 outputs", async () => {
  await withFixture(async ({ repo, root }) => {
    const seen: PlannerInput[] = [];
    const generate = (outputs: string[]) => ({
      id: "gen",
      kind: "generate" as const,
      title: "生成数据",
      files: [],
      intent: "运行生成脚本",
      estNewLines: 0,
      command: ["node", "src/gen.mjs"],
      outputs,
    });
    const verify = {
      id: "verify",
      kind: "verify" as const,
      title: "验收",
      files: [],
      intent: "跑测试",
      estNewLines: 0,
    };
    const planner = new ScriptedPlanner((input: PlannerInput) => {
      seen.push(input);
      const fixed = input.failure?.summary?.includes("data/result.json") === true;
      return {
        steps: fixed
          ? [generate(["data/result.json"]), verify]
          : [
              {
                id: "script",
                kind: "feature" as const,
                title: "写生成脚本",
                files: ["src/gen.mjs", "src/math.ts"],
                intent: "修复 add 并写脚本",
                estNewLines: 20,
              },
              generate(["data/wrong.json"]),
              verify,
            ],
        constraints: [],
        assumptions: [],
      };
    });

    const result = await runTask({
      task: "修复 add 并生成 data/result.json",
      repoPath: repo,
      mode: "isolated",
      allowUnisolated: true,
      config: configFor(root),
      planner,
      coder: new ScriptedCoder({
        script: [
          {
            edits: [
              { path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a + b", reason: "fix" },
              {
                path: "src/gen.mjs",
                op: "create",
                newText: [
                  'import { mkdirSync, writeFileSync } from "node:fs";',
                  'mkdirSync("data", { recursive: true });',
                  'writeFileSync("data/result.json", "ok\\n");',
                  "",
                ].join("\n"),
                reason: "gen",
              },
            ],
          },
        ],
      }),
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    assert.equal(seen.length, 2);
    assert.match(seen[1]?.failure?.summary ?? "", /data\/result\.json/);

    const events = await readEvents(result.runPath);
    const runs = events.filter((event) => event.type === "script_run");
    assert.ok(runs.some((event) => event.data.reason === "output_denied"));
    assert.ok(runs.some((event) => event.data.reason === null));
  });
});

test("generate：修改已跟踪文件且 outputs 覆盖 → 成功", async () => {
  await withFixture(async ({ repo, root }) => {
    await mkdir(join(repo, "data"), { recursive: true });
    await mkdir(join(repo, "scripts"), { recursive: true });
    await writeFile(join(repo, "data", "out.txt"), "before\n");
    await writeFile(
      join(repo, "scripts", "modify.mjs"),
      'import { appendFileSync } from "node:fs";\nappendFileSync("data/out.txt", "after\\n");\n',
    );
    await git(repo, "add", "-A");
    await git(repo, "commit", "-m", "add generate fixture");

    const plan: Plan = {
      steps: [
        {
          id: "gen",
          kind: "generate",
          title: "追加数据",
          files: [],
          intent: "修改已跟踪文件",
          estNewLines: 0,
          command: ["node", "scripts/modify.mjs"],
          outputs: ["data/out.txt"],
        },
        { id: "verify", kind: "verify", title: "验收", files: [], intent: "跑测试", estNewLines: 0 },
      ],
      constraints: [],
      assumptions: [],
    };

    const result = await runTask({
      task: "追加数据",
      repoPath: repo,
      mode: "isolated",
      allowUnisolated: true,
      config: configFor(root, {}, 'node -e "process.exit(0)"'),
      planner: new ScriptedPlanner(() => plan),
      coder: new ScriptedCoder({}),
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    assert.equal(await readFile(join(result.workPath, "data", "out.txt"), "utf8"), "before\nafter\n");
    const events = await readEvents(result.runPath);
    const run = events.find((event) => event.type === "script_run");
    assert.deepEqual(run?.data.changedPaths, ["data/out.txt"]);
  });
});

test("coder tool loop：多次 apply_edit 按单次大小限流，不累计误杀", async () => {
  await withFixture(async ({ repo, root }) => {
    const chunk = "x".repeat(5000);
    const coder: Coder = {
      async code() {
        throw new Error("不应走结构化 coder");
      },
      session(input: CoderInput): CoderSession {
        return {
          async next() {
            const tools = input.coderTools;
            assert.ok(tools);
            await tools.applyEdit({
              path: "src/math.ts",
              op: "replace",
              oldText: "a - b",
              newText: `a + b /* M1 ${chunk} */`,
              reason: "first",
            });
            await tools.applyEdit({
              path: "src/extra.ts",
              op: "create",
              newText: `export const extra = "${chunk}";\n`,
              reason: "second",
            });
            return { edits: [], done: true };
          },
        };
      },
    };

    const plan: Plan = {
      steps: [
        {
          id: "step-1",
          kind: "feature",
          title: "修复 add",
          files: ["src/math.ts", "src/extra.ts"],
          intent: "让 add 返回和",
          estNewLines: 10,
        },
      ],
      constraints: [],
      assumptions: [],
    };
    const result = await runTask({
      task: "修复 add",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root),
      planner: new ScriptedPlanner(() => plan),
      coder,
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    const content = await readFile(join(result.workPath, "src", "extra.ts"), "utf8");
    assert.match(content, /x{5000}/);
  });
});

test("OUTPUT_TOO_LARGE：失败原因回传 planner 后允许缩小编辑", async () => {
  await withFixture(async ({ repo, root }) => {
    const seen: PlannerInput[] = [];
    const huge = `a + b /* ${"x".repeat(9000)} */`;
    const coder = new ScriptedCoder({
      "step-1": [
        {
          edits: [
            { path: "src/math.ts", op: "replace", oldText: "a - b", newText: huge, reason: "too big" },
          ],
        },
        {
          edits: [
            { path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a + b", reason: "small" },
          ],
        },
      ],
    });

    const result = await runTask({
      task: "修复 add",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root),
      planner: new ScriptedPlanner((input: PlannerInput) => {
        seen.push(input);
        return PLAN;
      }),
      coder,
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    assert.equal(seen.length, 2);
    assert.match(seen[1]?.failure?.summary ?? "", /8000/);
  });
});

test("budget_soft：80% 软闸记录事件，hard cap 仍然停止", async () => {
  await withFixture(async ({ repo, root }) => {
    const planner = {
      async plan() {
        recordUsage(
          { usage_metadata: { input_tokens: 1000, output_tokens: 0, total_tokens: 1000 } },
          "deepseek-v4-pro",
        );
        return PLAN;
      },
    };
    const result = await runTask({
      task: "修复 add",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, { maxCostPerRun: 0.0001 }),
      planner,
      coder: new ScriptedCoder({}),
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "fail");
    assert.equal(result.terminatedReason, "BUDGET_EXHAUSTED");
    const events = await readEvents(result.runPath);
    const soft = events.find((event) => event.type === "budget_soft");
    assert.ok(soft);
    assert.match(String(soft?.data.reason), /成本/u);
  });
});

test("codeNode：BudgetExceededError 立即终止，不回 code 重试", async () => {
  const { BudgetExceededError } = await import("../src/roles/budget.ts");
  await withFixture(async ({ repo, root }) => {
    const coder: Coder = {
      async code() {
        throw new BudgetExceededError("成本 5/5 元");
      },
    };
    const result = await runTask({
      task: "修复 add",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root),
      planner: new ScriptedPlanner(() => PLAN),
      coder,
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "fail");
    assert.equal(result.terminatedReason, "BUDGET_EXHAUSTED");
    const events = await readEvents(result.runPath);
    assert.equal(events.filter((event) => event.type === "retry").length, 0);
    const finished = events.find((event) => event.type === "run_finished");
    assert.match(String(finished?.data.message ?? ""), /成本 5\/5 元/);
  });
});

test("codeNode：非 ToolError 不吞消息，写入 schema_violation", async () => {
  await withFixture(async ({ repo, root }) => {
    const coder: Coder = {
      async code() {
        throw new Error("boom from coder");
      },
    };
    const result = await runTask({
      task: "修复 add",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root),
      planner: new ScriptedPlanner(() => PLAN),
      coder,
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "fail");
    const events = await readEvents(result.runPath);
    const failure = events.find(
      (event) => event.type === "schema_violation" && event.data.phase === "code",
    );
    assert.ok(failure);
    assert.match(String(failure?.data.message), /boom from coder/);
  });
});

test("maxSteps：step 重试不占用下一步的步数预算", async () => {
  await withFixture(async ({ repo, root }) => {
    const plan: Plan = {
      steps: [
        {
          id: "fix",
          kind: "feature",
          title: "修",
          files: ["src/math.ts"],
          intent: "修",
          estNewLines: 10,
          verify: ["node --test test/add.test.ts"],
        },
        { id: "verify", kind: "verify", title: "验收", files: [], intent: "跑", estNewLines: 0 },
      ],
      constraints: [],
      assumptions: [],
    };
    const result = await runTask({
      task: "修复 add",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, { maxSteps: 2 }),
      planner: new ScriptedPlanner([plan]),
      coder: new ScriptedCoder({
        fix: [
          { edits: [{ path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a * b", reason: "先错" }] },
          { edits: [{ path: "src/math.ts", op: "replace", oldText: "a * b", newText: "a + b", reason: "修" }] },
        ],
      }),
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    assert.equal(result.terminatedReason, undefined);
  });
});

test("plan_proposed：记录 bootstrap 审计字段", async () => {
  await withFixture(async ({ repo, root }) => {
    const result = await runTask({
      task: "修复 add",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root),
      planner: new ScriptedPlanner([PLAN]),
      coder: new ScriptedCoder({
        "step-1": [
          {
            edits: [
              { path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a + b", reason: "fix" },
            ],
          },
        ],
      }),
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    const events = await readEvents(result.runPath);
    const plan = events.find((event) => event.type === "plan_proposed");
    assert.equal(plan?.data.hasBootstrap, false);
    assert.deepEqual(plan?.data.featureFiles, ["src/math.ts"]);
    assert.deepEqual(plan?.data.bootstrapFiles, []);
    assert.equal(plan?.data.existingTestFiles, 1);
    assert.equal(plan?.data.verificationGap, true);
  });
});

test("plan_guard：feature 可在已有包下新建源码并落盘", async () => {
  await withFixture(async ({ repo, root }) => {
    const result = await runTask({
      task: "新增 src/new.ts",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, {}, 'node -e "process.exit(0)"'),
      planner: new ScriptedPlanner([NEW_FILE_PLAN]),
      coder: new ScriptedCoder({
        new: [{ edits: [{ path: "src/new.ts", op: "create", newText: "export const x = 1;\n", reason: "新建" }] }],
      }),
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    assert.equal(await readFile(join(result.workPath, "src", "new.ts"), "utf8"), "export const x = 1;\n");
  });
});

test("plan_guard：最多免费重试 2 次，之后仍失败", async () => {
  await withFixture(async ({ repo, root }) => {
    let plannerCalls = 0;
    const planner = new ScriptedPlanner(() => {
      plannerCalls += 1;
      return GHOST_PLAN;
    });
    const coder: Coder = {
      async code(): Promise<never> {
        throw new Error("坏计划不能进入 coder");
      },
    };

    const result = await runTask({
      task: "add 2 + 3 应该等于 5",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, { maxReplans: 0 }),
      planner,
      coder,
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "fail");
    assert.equal(result.terminatedReason, "SCHEMA_VIOLATION");
    assert.equal(plannerCalls, 3);
    assert.equal(result.replans, 0);
  });
});

const RETRY_PLAN: Plan = {
  steps: [
    { id: "impl", kind: "feature", title: "实现", files: ["src/math.ts"], intent: "修 add", estNewLines: 10 },
    { id: "check", kind: "verify", title: "验收", files: [], intent: "跑测试", estNewLines: 0 },
  ],
  constraints: [],
  assumptions: [],
};

test("F：verify 失败回到最近的非空 feature 步重试", async () => {
  await withFixture(async ({ repo, root }) => {
    const calls: Array<{ stepId: string; previousFailure?: string }> = [];
    const coder: Coder = {
      async code(input: CoderInput) {
        calls.push({ stepId: input.step.id, previousFailure: input.previousFailure?.code });
        if (calls.length === 1) {
          return {
            edits: [
              { path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a * b", reason: "先改错" },
            ],
          };
        }
        assert.equal(input.step.id, "impl", "重试必须回到 feature 步，而不是 verify 步");
        assert.equal(input.previousFailure?.code, "TEST_FAILED");
        assert.ok((input.previousFailure?.detail?.failures.length ?? 0) > 0);
        return {
          edits: [
            { path: "src/math.ts", op: "replace", oldText: "a * b", newText: "a + b", reason: "按验收失败修复" },
          ],
        };
      },
    };

    const result = await runTask({
      task: "add 2 + 3 应该等于 5",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, { maxAttemptsPerStep: 2 }),
      planner: new ScriptedPlanner([RETRY_PLAN]),
      coder,
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    assert.equal(result.replans, 0);
    assert.deepEqual(calls.map((call) => call.stepId), ["impl", "impl"]);
    assert.equal(calls[1]?.previousFailure, "TEST_FAILED");
    assert.equal(await readFile(join(result.workPath, "src", "math.ts"), "utf8"), GOOD_MATH);

    const events = await readEvents(result.runPath);
    const redirect = events.find(
      (event) => event.type === "retry" && event.data.redirectedFrom === "check",
    );
    assert.ok(redirect, "应记录 verify → feature 的回退");
    assert.equal(redirect?.data.stepId, "impl");
  });
});

test("F：同一个 verify 只回退一次，第二次失败直接终止", async () => {
  await withFixture(async ({ repo, root }) => {
    const calls: string[] = [];
    const coder: Coder = {
      async code(input: CoderInput) {
        calls.push(input.step.id);
        const first = calls.length === 1;
        return {
          edits: [
            {
              path: "src/math.ts",
              op: "replace",
              oldText: first ? "a - b" : "a * b",
              newText: first ? "a * b" : "a / b",
              reason: "一直改错",
            },
          ],
        };
      },
    };

    const result = await runTask({
      task: "add 2 + 3 应该等于 5",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, { maxAttemptsPerStep: 2 }),
      planner: new ScriptedPlanner([RETRY_PLAN]),
      coder,
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "fail");
    assert.equal(result.terminatedReason, "TEST_FAILED");
    assert.deepEqual(calls, ["impl", "impl"], "只允许一次 verify → feature 回退");
    assert.equal(result.attempts, 2);
  });
});

const RETAIN_PLAN_1: Plan = {
  steps: [
    { id: "impl", kind: "feature", title: "先实现", files: ["src/math.ts"], intent: "改 add", estNewLines: 10 },
    { id: "extra", kind: "feature", title: "缺信息", files: ["src/math.ts"], intent: "继续", estNewLines: 10 },
  ],
  constraints: [],
  assumptions: [],
};

const RETAIN_PLAN_2: Plan = {
  steps: [
    { id: "check", kind: "verify", title: "验收", files: [], intent: "跑测试", estNewLines: 0 },
  ],
  constraints: [],
  assumptions: [],
};

test("replan：保留已完成的 feature 步，verify 失败仍能回退到它", async () => {
  await withFixture(async ({ repo, root }) => {
    const plannerInputs: PlannerInput[] = [];
    const planner = new ScriptedPlanner((input) => {
      plannerInputs.push(input);
      return plannerInputs.length === 1 ? RETAIN_PLAN_1 : RETAIN_PLAN_2;
    });
    const calls: string[] = [];
    const coder: Coder = {
      async code(input: CoderInput) {
        calls.push(input.step.id);
        if (input.step.id === "extra") {
          return { edits: [], needMoreInfo: "需要更多信息" };
        }
        if (calls.filter((call) => call === "impl").length === 1) {
          return {
            edits: [
              { path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a * b", reason: "先改错" },
            ],
          };
        }
        assert.equal(input.step.id, "impl");
        assert.equal(input.previousFailure?.code, "TEST_FAILED");
        return {
          edits: [
            { path: "src/math.ts", op: "replace", oldText: "a * b", newText: "a + b", reason: "按验收失败修复" },
          ],
        };
      },
    };

    const result = await runTask({
      task: "add 2 + 3 应该等于 5",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, { maxReplans: 1, maxAttemptsPerStep: 2 }),
      planner,
      coder,
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    assert.equal(result.replans, 1);
    assert.deepEqual(calls, ["impl", "extra", "impl"]);
    assert.ok(
      (plannerInputs[1]?.completed ?? []).some((line) => line.startsWith("impl:")),
      "重规划必须把已完成的 feature 告知 planner",
    );
    assert.equal(await readFile(join(result.workPath, "src", "math.ts"), "utf8"), GOOD_MATH);

    const events = await readEvents(result.runPath);
    assert.ok(events.some((event) => event.type === "replan"));
    const redirect = events.find(
      (event) => event.type === "retry" && event.data.redirectedFrom === "check",
    );
    assert.ok(redirect, "replan 后 verify 失败仍应回退到保留的 feature");
    assert.equal(redirect?.data.stepId, "impl");
  });
});

const INJECT_PLAN: Plan = {
  steps: [
    { id: "boot", kind: "bootstrap", title: "补测试", files: ["test/throttle.test.ts"], intent: "补测试", estNewLines: 10 },
    { id: "fix", kind: "feature", title: "修", files: ["src/math.ts"], intent: "修 add", estNewLines: 10 },
    { id: "verify", kind: "verify", title: "验收", files: [], intent: "跑测试", estNewLines: 0 },
  ],
  constraints: [],
  assumptions: [],
};

test("C：bootstrap 自动注入同包已有测试作为模板", async () => {
  await withFixture(async ({ repo, root }) => {
    let template: { path: string; content: string } | undefined;
    const coder: Coder = {
      async code(input: CoderInput) {
        if (input.step.id === "boot") {
          template = (
            input as CoderInput & {
              bootstrapTemplate?: { path: string; content: string };
            }
          ).bootstrapTemplate;
          return {
            edits: [{ path: "test/throttle.test.ts", op: "create", newText: MATH_TEST, reason: "补测试" }],
          };
        }
        return {
          edits: [{ path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a + b", reason: "修" }],
        };
      },
    };

    const result = await runTask({
      task: "add 2 + 3 应该等于 5",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root),
      planner: new ScriptedPlanner([INJECT_PLAN]),
      coder,
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    assert.equal(template?.path, "test/add.test.ts");
    assert.match(template?.content ?? "", /assert\.equal\(add\(2, 3\), 5\)/);
  });
});

const TARGET_CHECK_PLAN: Plan = {
  steps: [
    {
      id: "impl",
      kind: "feature",
      title: "实现",
      files: ["src/math.ts"],
      intent: "修 add",
      estNewLines: 10,
      verify: ["node --test test/add.test.ts"],
    },
  ],
  constraints: [],
  assumptions: [],
};

test("coder loop：feature 步用 step.verify 做步内自检，而不是只跑 compile", async () => {
  await withFixture(async ({ repo, root }) => {
    const observations: Array<string | undefined> = [];
    let turn = 0;
    const coder: Coder = {
      async code(): Promise<never> {
        throw new Error("session 存在时不应调用 code()");
      },
      session(): CoderSession {
        return {
          next: async (_input, observation) => {
            observations.push(observation);
            turn += 1;
            if (turn === 1) {
              return {
                edits: [
                  { path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a * b", reason: "先改错" },
                ],
                done: false,
              };
            }
            assert.ok((observation?.length ?? 0) > 0, "第二轮必须收到目标测试输出");
            return {
              edits: [
                { path: "src/math.ts", op: "replace", oldText: "a * b", newText: "a + b", reason: "按目标测试修复" },
              ],
              done: true,
            };
          },
        };
      },
    };

    const result = await runTask({
      task: "add 2 + 3 应该等于 5",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, {
        maxSelfChecks: 2,
        selfCheckCommand: 'node -e "process.exit(0)"',
      }),
      planner: new ScriptedPlanner([TARGET_CHECK_PLAN]),
      coder,
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    assert.equal(result.attempts, 1, "目标测试失败必须在同一步内续轮，不能靠外层重试");
    assert.equal(observations.length, 2);
    assert.equal(await readFile(join(result.workPath, "src", "math.ts"), "utf8"), GOOD_MATH);

    const events = await readEvents(result.runPath);
    const selfChecks = events.filter((event) => event.type === "self_check");
    assert.equal(selfChecks.length, 2);
    assert.equal(selfChecks[0]?.data.command, "node --test test/add.test.ts");
    assert.equal(selfChecks[1]?.data.command, "node --test test/add.test.ts");
    assert.equal(selfChecks[0]?.data.passed, false);
    assert.equal(selfChecks[1]?.data.passed, true);
  });
});

const INTERMEDIATE_PLAN: Plan = {
  steps: [
    {
      id: "repo",
      kind: "feature",
      title: "先加仓储",
      files: ["src/math.ts"],
      intent: "仓储",
      estNewLines: 10,
      verify: ["node --test test/add.test.ts"],
    },
    {
      id: "impl",
      kind: "feature",
      title: "再接服务",
      files: ["src/math.ts"],
      intent: "服务",
      estNewLines: 10,
      verify: ["node --test test/add.test.ts"],
    },
    { id: "check", kind: "verify", title: "验收", files: [], intent: "跑测试", estNewLines: 0 },
  ],
  constraints: [],
  assumptions: [],
};

test("coder loop：中间 feature 不提前跑后续目标测试，最后一个 feature 才跑", async () => {
  await withFixture(async ({ repo, root }) => {
    const observations: Array<string | undefined> = [];
    let turn = 0;
    let repoCalls = 0;
    const coder: Coder = {
      async code(): Promise<never> {
        throw new Error("session 存在时不应调用 code()");
      },
      session(): CoderSession {
        return {
          next: async (_input, observation) => {
            observations.push(observation);
            turn += 1;
            if (turn === 1) {
              repoCalls += 1;
              return {
                edits: [
                  { path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a * b", reason: "仓储先用错实现" },
                ],
                done: false,
              };
            }
            if (turn === 2) {
              return {
                edits: [
                  { path: "src/math.ts", op: "replace", oldText: "a * b", newText: "a / b", reason: "服务先改错" },
                ],
                done: false,
              };
            }
            assert.ok((observation?.length ?? 0) > 0, "最后一个 feature 必须看到目标测试输出");
            return {
              edits: [
                { path: "src/math.ts", op: "replace", oldText: "a / b", newText: "a + b", reason: "按目标测试修复" },
              ],
              done: true,
            };
          },
        };
      },
    };

    const result = await runTask({
      task: "add 2 + 3 应该等于 5",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, {
        maxSelfChecks: 2,
        selfCheckCommand: 'node -e "process.exit(0)"',
      }),
      planner: new ScriptedPlanner([INTERMEDIATE_PLAN]),
      coder,
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    assert.equal(result.attempts, 1);
    assert.equal(repoCalls, 1);
    assert.equal(observations.length, 3);
    assert.equal(await readFile(join(result.workPath, "src", "math.ts"), "utf8"), GOOD_MATH);

    const events = await readEvents(result.runPath);
    const selfChecks = events.filter((event) => event.type === "self_check");
    assert.deepEqual(
      selfChecks.map((event) => event.data.command),
      [
        'node -e "process.exit(0)"',
        "node --test test/add.test.ts",
        "node --test test/add.test.ts",
      ],
    );
    assert.deepEqual(
      selfChecks.map((event) => event.data.passed),
      [true, false, true],
    );
  });
});

const FALLBACK_PLAN: Plan = {
  steps: [
    { id: "impl", kind: "feature", title: "实现", files: ["src/math.ts"], intent: "修 add", estNewLines: 10 },
    { id: "check", kind: "verify", title: "验收", files: [], intent: "跑测试", estNewLines: 0 },
  ],
  constraints: [],
  assumptions: [],
};

test("coder loop：最后一个 feature 没有 step.verify 时回退到最终 verify 命令", async () => {
  await withFixture(async ({ repo, root }) => {
    const observations: Array<string | undefined> = [];
    let turn = 0;
    const coder: Coder = {
      async code(): Promise<never> {
        throw new Error("session 存在时不应调用 code()");
      },
      session(): CoderSession {
        return {
          next: async (_input, observation) => {
            observations.push(observation);
            turn += 1;
            if (turn === 1) {
              return {
                edits: [
                  { path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a * b", reason: "先改错" },
                ],
                done: false,
              };
            }
            assert.ok((observation?.length ?? 0) > 0, "回退到最终 verify 后必须收到测试输出");
            return {
              edits: [
                { path: "src/math.ts", op: "replace", oldText: "a * b", newText: "a + b", reason: "按测试修复" },
              ],
              done: true,
            };
          },
        };
      },
    };

    const result = await runTask({
      task: "add 2 + 3 应该等于 5",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, {
        maxSelfChecks: 2,
        selfCheckCommand: 'node -e "process.exit(0)"',
      }),
      planner: new ScriptedPlanner([FALLBACK_PLAN]),
      coder,
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    assert.equal(result.attempts, 1);
    assert.equal(observations.length, 2);
    const events = await readEvents(result.runPath);
    const selfChecks = events.filter((event) => event.type === "self_check");
    assert.equal(selfChecks.length, 2);
    assert.equal(selfChecks[0]?.data.command, "node --test test/add.test.ts");
    assert.equal(selfChecks[1]?.data.command, "node --test test/add.test.ts");
    assert.equal(selfChecks[0]?.data.passed, false);
    assert.equal(selfChecks[1]?.data.passed, true);
  });
});

const SETUP_FAILURE_PLAN: Plan = {
  steps: [
    { id: "boot", kind: "bootstrap", title: "补测试", files: ["test/probe.test.ts"], intent: "补测试", estNewLines: 10 },
    { id: "fix", kind: "feature", title: "修", files: ["src/math.ts"], intent: "修 add", estNewLines: 10 },
    { id: "verify", kind: "verify", title: "验收", files: [], intent: "跑测试", estNewLines: 0 },
  ],
  constraints: [],
  assumptions: [],
};

test("bootstrap：SQL/401 setup 失败判 INVALID_TEST，回同一步修测试", async () => {
  await withFixture(async ({ repo, root }) => {
    let bootCalls = 0;
    const coder: Coder = {
      async code(input: CoderInput) {
        if (input.step.id === "boot") {
          bootCalls += 1;
          if (bootCalls === 1) {
            return {
              edits: [
                { path: "test/probe.test.ts", op: "create", newText: "export {};\n", reason: "先写坏测试" },
              ],
            };
          }
          assert.equal(input.previousFailure?.code, "INVALID_TEST");
          return {
            edits: [
              { path: "test/probe.test.ts", op: "create", newText: MATH_TEST, reason: "修测试" },
            ],
          };
        }
        return {
          edits: [
            { path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a + b", reason: "修" },
          ],
        };
      },
    };

    let testerCalls = 0;
    const tester: Tester = {
      async verify(input) {
        testerCalls += 1;
        if (testerCalls === 1) {
          return {
            command: input.command,
            exitCode: 1,
            passed: false,
            failures: [],
            durationMs: 1,
            output: "BadSqlGrammar: SELECT count FROM notification",
          };
        }
        if (testerCalls === 2 || testerCalls === 3) {
          return {
            command: input.command,
            exitCode: 1,
            passed: false,
            failures: [{ test: "add", message: "expected 5" }],
            durationMs: 1,
            output: "expected: <5> but was: <6>",
          };
        }
        return {
          command: input.command,
          exitCode: 0,
          passed: true,
          failures: [],
          durationMs: 1,
          output: "",
        };
      },
    };

    const result = await runTask({
      task: "add 2 + 3 应该等于 5",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, { maxReplans: 0 }),
      planner: new ScriptedPlanner([SETUP_FAILURE_PLAN]),
      coder,
      tester,
    });

    assert.equal(result.verdict, "pass");
    assert.equal(bootCalls, 2, "setup 失败后必须回到 bootstrap 修测试");
    const events = await readEvents(result.runPath);
    assert.ok(
      events.some(
        (event) =>
          event.type === "verdict" &&
          event.data.stepId === "boot" &&
          event.data.code === "INVALID_TEST",
      ),
    );
  });
});

test("orchestrator：两次都失败且 replans=0 → 判 TEST_FAILED，工作副本被回滚", async () => {
  await withFixture(async ({ repo, root }) => {
    const config = configFor(root, { maxReplans: 0 });
    const bad1 = {
      edits: [
        { path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a * b", reason: "改错" },
      ],
    };
    const bad2 = {
      edits: [
        { path: "src/math.ts", op: "replace", oldText: "a * b", newText: "a / b", reason: "还错" },
      ],
    };
    const result = await runTask({
      task: "add 2 + 3 应该等于 5",
      repoPath: repo,
      mode: "isolated",
      config,
      planner: new ScriptedPlanner([PLAN]),
      coder: new ScriptedCoder({ "step-1": [bad1, bad2] }),
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "fail");
    assert.equal(result.terminatedReason, "TEST_FAILED");
    // 增量修复：最终失败也保留最后一次尝试的改动，交由人 review
    assert.equal(await readFile(join(result.workPath, "src", "math.ts"), "utf8"), "export const add = (a: number, b: number): number => a / b;\n");
  });
});

test("orchestrator：越权改文件 → TOOL_DENIED，不会落盘", async () => {
  await withFixture(async ({ repo, root }) => {
    const config = configFor(root, { maxReplans: 0, maxAttemptsPerStep: 1 }, "node --test test/math.test.ts");
    const result = await runTask({
      task: "改 math",
      repoPath: repo,
      mode: "isolated",
      config,
      planner: new ScriptedPlanner([PLAN]),
      coder: new ScriptedCoder({
        "step-1": [
          {
            edits: [
              { path: "test/add.test.ts", op: "replace", oldText: "5", newText: "6", reason: "改判据" },
            ],
          },
          {
            edits: [
              { path: "test/add.test.ts", op: "replace", oldText: "5", newText: "7", reason: "再改判据" },
            ],
          },
        ],
      }),
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "fail");
    assert.equal(result.terminatedReason, "TOOL_DENIED");
    assert.equal(await readFile(join(result.workPath, "test", "add.test.ts"), "utf8"), MATH_TEST);
  });
});

const BOOTSTRAP_PLAN: Plan = {
  steps: [
    { id: "boot", kind: "bootstrap", title: "补测试", files: ["test/math.test.ts"], intent: "补一个能暴露缺陷的测试", estNewLines: 10 },
    { id: "fix", kind: "feature", title: "修 add", files: ["src/math.ts"], intent: "让测试通过", estNewLines: 10 },
    { id: "verify", kind: "verify", title: "验收", files: [], intent: "跑测试", estNewLines: 10 },
  ],
  constraints: [],
  assumptions: [],
};

async function withUntestedFixture(fn: (paths: { repo: string; root: string }) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "pct-boot-"));
  const repo = join(root, "repo");
  try {
    await mkdir(join(repo, "src"), { recursive: true });
    await writeFile(join(repo, "src", "math.ts"), BUGGY_MATH);
    await git(repo, "init", "-b", "main");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-m", "baseline");
    await fn({ repo, root });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("bootstrap：新测试在坏代码上失败 → 基线红-绿通过 → 冻结 H1 → feature 修复后 pass", async () => {
  await withUntestedFixture(async ({ repo, root }) => {
    const config = configFor(root, {}, "node --test test/math.test.ts");
    const result = await runTask({
      task: "add 结果不对",
      repoPath: repo,
      mode: "isolated",
      config,
      planner: new ScriptedPlanner([BOOTSTRAP_PLAN]),
      coder: new ScriptedCoder({
        boot: [{ edits: [{ path: "test/math.test.ts", op: "create", newText: MATH_TEST, reason: "补测试" }] }],
        fix: [{ edits: [{ path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a + b", reason: "修" }] }],
      }),
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    assert.equal(await readFile(join(result.workPath, "src", "math.ts"), "utf8"), GOOD_MATH);

    const events = await readEvents(result.runPath);
    const baselineRuns = events.filter(
      (event) => event.type === "test_run" && event.data.phase === "baseline-red",
    );
    assert.equal(baselineRuns.length, 1, "必须真的在基线上跑过一次");
    assert.equal(baselineRuns[0]?.data.passed, false);
  });
});

test("bootstrap：先实现后写测试，当前通过但 baseline 失败 → 有效", async () => {
  await withUntestedFixture(async ({ repo, root }) => {
    const result = await runTask({
      task: "add 结果不对",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, { maxReplans: 0 }, "node --test test/probe.test.ts"),
      planner: new ScriptedPlanner([{
        steps: [
          { id: "fix", kind: "feature", title: "修", files: ["src/math.ts"], intent: "修", estNewLines: 10 },
          { id: "boot", kind: "bootstrap", title: "补测试", files: ["test/probe.test.ts"], intent: "补测试", estNewLines: 10 },
          { id: "check", kind: "verify", title: "验收", files: [], intent: "跑", estNewLines: 0 },
        ],
        constraints: [],
        assumptions: [],
      }]),
      coder: new ScriptedCoder({
        fix: [{ edits: [{ path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a + b", reason: "修" }] }],
        boot: [{ edits: [{ path: "test/probe.test.ts", op: "create", newText: MATH_TEST, reason: "补测试" }] }],
      }),
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    const events = await readEvents(result.runPath);
    const baseline = events.find(
      (event) => event.type === "test_run" && event.data.phase === "baseline-red",
    );
    assert.ok(baseline, "必须真的在 baseline 上跑过新测试");
    assert.equal(baseline?.data.passed, false);
  });
});

test("bootstrap：验收命令没收集到新测试（exit 4）→ INVALID_TEST", async () => {
  await withUntestedFixture(async ({ repo, root }) => {
    const tester: Tester = {
      async verify(input) {
        return {
          command: input.command,
          exitCode: 4,
          passed: false,
          failures: [],
          durationMs: 1,
          output: "no tests ran",
        };
      },
    };
    const result = await runTask({
      task: "add 结果不对",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, { maxReplans: 0 }),
      planner: new ScriptedPlanner([BOOTSTRAP_PLAN]),
      coder: new ScriptedCoder({
        boot: [
          { edits: [{ path: "test/math.test.ts", op: "create", newText: MATH_TEST, reason: "补测试" }] },
          { edits: [{ path: "test/math.test.ts", op: "create", newText: MATH_TEST, reason: "补测试" }] },
        ],
        fix: [{ edits: [{ path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a + b", reason: "修" }] }],
      }),
      tester,
    });

    assert.equal(result.verdict, "fail");
    assert.equal(result.terminatedReason, "INVALID_TEST");
    const events = await readEvents(result.runPath);
    assert.ok(
      events.some(
        (event) =>
          event.type === "verdict" &&
          event.data.stepId === "boot" &&
          event.data.code === "INVALID_TEST",
      ),
    );
  });
});

test("bootstrap：新测试在坏代码上就通过 → INVALID_TEST", async () => {
  await withUntestedFixture(async ({ repo, root }) => {
    const config = configFor(root, { maxReplans: 0, maxAttemptsPerStep: 1 }, "node --test test/math.test.ts");
    const result = await runTask({
      task: "add 结果不对",
      repoPath: repo,
      mode: "isolated",
      config,
      planner: new ScriptedPlanner([BOOTSTRAP_PLAN]),
      coder: new ScriptedCoder({
        boot: [{
          edits: [{
            path: "test/math.test.ts",
            op: "create",
            newText: 'import test from "node:test";\ntest("永远通过", () => {});\n',
            reason: "永真测试",
          }],
        }],
      }),
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "fail");
    assert.equal(result.terminatedReason, "INVALID_TEST");
  });
});

test("orchestrator：单次输出超 maxEditCharsPerCall → OUTPUT_TOO_LARGE，不落盘", async () => {
  await withFixture(async ({ repo, root }) => {
    const config = configFor(root, { maxReplans: 0, maxEditCharsPerCall: 10 });
    const big = "x".repeat(50);
    const result = await runTask({
      task: "写一个大文件",
      repoPath: repo,
      mode: "isolated",
      config,
      planner: new ScriptedPlanner([{ ...PLAN, steps: [{ ...PLAN.steps[0]!, files: ["src/math.ts"], estNewLines: 100 }] }]),
      coder: new ScriptedCoder({
        "step-1": [{ edits: [{ path: "src/math.ts", op: "replace", oldText: "a - b", newText: big, reason: "太大" }] }],
      }),
      tester: createCommandTester(),
    });
    assert.equal(result.verdict, "fail");
    assert.equal(result.terminatedReason, "OUTPUT_TOO_LARGE");
  });
});

test("重规划保留已完成的 bootstrap 与 H1，不回到仓库起点", async () => {
  await withUntestedFixture(async ({ repo, root }) => {
    const config = configFor(root, { maxReplans: 1, maxAttemptsPerStep: 1 }, "node --test test/math.test.ts");
    const plan1: Plan = {
      steps: [
        { id: "boot", kind: "bootstrap", title: "补测试", files: ["test/math.test.ts"], intent: "补测试", estNewLines: 10 },
        { id: "f1", kind: "feature", title: "修", files: ["src/math.ts"], intent: "修", estNewLines: 10 },
      ],
      constraints: ["不改测试"],
      assumptions: [],
    };
    const plan2: Plan = {
      steps: [
        { id: "f2", kind: "feature", title: "修", files: ["src/math.ts"], intent: "修", estNewLines: 10 },
        { id: "v", kind: "verify", title: "验收", files: [], intent: "跑测试", estNewLines: 0 },
      ],
      constraints: ["不改测试"],
      assumptions: [],
    };

    const result = await runTask({
      task: "add 结果不对",
      repoPath: repo,
      mode: "isolated",
      config,
      planner: new ScriptedPlanner([plan1, plan2]),
      coder: new ScriptedCoder({
        boot: [{ edits: [{ path: "test/math.test.ts", op: "create", newText: MATH_TEST, reason: "补测试" }] }],
        f1: [{ edits: [], needMoreInfo: "需要更多信息" }],
        f2: [{ edits: [{ path: "src/math.ts", op: "replace", oldText: "a - b", newText: "a + b", reason: "修" }] }],
      }),
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    assert.equal(await readFile(join(result.workPath, "test", "math.test.ts"), "utf8"), MATH_TEST);
    const events = await readEvents(result.runPath);
    assert.ok(events.some((event) => event.type === "replan"), "应发生重规划");
    const replanEvent = events.find((event) => event.type === "replan");
    assert.equal(replanEvent?.data.replans, 1);
    assert.match(String(replanEvent?.data.reason ?? ""), /需要更多信息/);
  });
});

const CREATE_THEN_EDIT_PLAN: Plan = {
  steps: [
    { id: "create", kind: "feature", title: "新建", files: ["src/new.ts"], intent: "新建文件", estNewLines: 10 },
    { id: "edit", kind: "feature", title: "改新文件", files: ["src/math.ts"], intent: "改本次新建文件", estNewLines: 10 },
    { id: "check", kind: "verify", title: "验收", files: [], intent: "跑", estNewLines: 0 },
  ],
  constraints: [],
  assumptions: [],
};

test("authorize：本次 run 新建的文件可以被后续步骤扩权修改", async () => {
  await withFixture(async ({ repo, root }) => {
    const result = await runTask({
      task: "先建 new.ts，再改它",
      repoPath: repo,
      mode: "isolated",
      config: configFor(root, { maxReplans: 0 }, 'node -e "process.exit(0)"'),
      planner: new ScriptedPlanner([CREATE_THEN_EDIT_PLAN]),
      coder: new ScriptedCoder({
        create: [
          {
            edits: [
              { path: "src/new.ts", op: "create", newText: "export const value = 1;\n", reason: "新建" },
            ],
          },
        ],
        edit: [
          { edits: [], authorize: ["src/new.ts"] },
          {
            edits: [
              { path: "src/new.ts", op: "replace", oldText: "= 1", newText: "= 2", reason: "改新文件" },
            ],
          },
        ],
      }),
      tester: createCommandTester(),
    });

    assert.equal(result.verdict, "pass");
    assert.equal(
      await readFile(join(result.workPath, "src", "new.ts"), "utf8"),
      "export const value = 2;\n",
    );

    const events = await readEvents(result.runPath);
    assert.ok(
      events.some(
        (event) =>
          event.type === "authorize" &&
          (event.data.accepted as string[] | undefined)?.includes("src/new.ts"),
      ),
    );
  });
});

test("authorize：先申请、批准后再写（两段式）", async () => {
  await withFixture(async ({ repo, root }) => {
    await writeFile(join(repo, "src", "extra.ts"), "export const e = 0;\n");
    await git(repo, "add", "-A");
    await git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "extra");
    const config = configFor(root, {}, "node -e \"process.exit(0)\"");
    const result = await runTask({
      task: "写 src/b.ts",
      repoPath: repo,
      mode: "isolated",
      config,
      planner: new ScriptedPlanner([{
        steps: [{ id: "s1", kind: "feature", title: "写", files: ["src/math.ts"], intent: "写", estNewLines: 10 }],
        constraints: [],
        assumptions: [],
      }]),
      coder: new ScriptedCoder({
        s1: [
          { edits: [], authorize: ["src/extra.ts"] },
          { edits: [{ path: "src/extra.ts", op: "replace", oldText: "0", newText: "1", reason: "写" }] },
        ],
      }),
      tester: createCommandTester(),
    });
    assert.equal(result.verdict, "pass");
    assert.equal(await readFile(join(result.workPath, "src", "extra.ts"), "utf8"), "export const e = 1;\n");
    const events = await readEvents(result.runPath);
    assert.ok(events.some((event) => event.type === "authorize" && (event.data.accepted as unknown[] | undefined)?.length === 1));
  });
});

test("narrowCheck：根据失败用例收窄自检命令", async () => {
  const { narrowCheck } = await import("../src/graph/runtime.ts");
  const failure = {
    code: "TEST_FAILED" as const,
    detail: { command: "x", exitCode: 1, passed: false, durationMs: 1, failures: [{ test: "FollowTest.followRepeat:108", message: "x" }] },
  };
  assert.equal(
    narrowCheck("mvn -q -f backend/pom.xml compile", failure),
    "mvn -q -f backend/pom.xml -Dtest=FollowTest test",
  );
});
