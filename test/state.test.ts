import test from "node:test";
import assert from "node:assert/strict";

import { FAILURE_CODES, type FailureCode, type VerifyResult } from "../src/protocol/schema.ts";
import {
  FAILURE_POLICY,
  classifyVerifyFailure,
  decideAfterTest,
  type Decision,
} from "../src/graph/decide.ts";
import {
  bumpAttempt,
  bumpReplan,
  initialRunState,
  restartWithPlan,
  startStep,
  type RunState,
} from "../src/state/state.ts";

const limits = { maxAttemptsPerStep: 2, maxReplans: 1 };

function stateWith(overrides: Partial<RunState>): RunState {
  const base = initialRunState({
    runId: "run-1",
    task: "修复 off-by-one",
    repoPath: "fixtures/off-by-one",
    plan: [
      { id: "step-1", kind: "feature", title: "修", files: ["src/a.ts"], intent: "修", estNewLines: 10 },
      { id: "step-2", kind: "verify", title: "验证", files: [], intent: "跑测试", estNewLines: 10 },
    ],
  });
  return { ...base, ...overrides };
}

function failedWith(code: FailureCode): Partial<RunState> {
  return {
    lastFailure: { code },
  };
}

test("FAILURE_POLICY：15 个错误码全覆盖，且路由与 §7 表一致", () => {
  assert.deepEqual(Object.keys(FAILURE_POLICY).sort(), [...FAILURE_CODES].sort());

  assert.deepEqual(FAILURE_POLICY.TEST_FAILED, { route: "coder", countsAttempt: true, retryLimit: 2 });
  assert.deepEqual(FAILURE_POLICY.COMPILE_ERROR, { route: "coder", countsAttempt: true, retryLimit: 2 });
  assert.deepEqual(FAILURE_POLICY.SCHEMA_VIOLATION, { route: "coder", countsAttempt: true, retryLimit: 2 });
  assert.deepEqual(FAILURE_POLICY.PATCH_CONFLICT, { route: "coder", countsAttempt: true, retryLimit: 2 });
  assert.deepEqual(FAILURE_POLICY.INVALID_TEST, { route: "coder", countsAttempt: true, retryLimit: 2 });

  assert.deepEqual(FAILURE_POLICY.INFO_INSUFFICIENT, {
    route: "planner",
    countsAttempt: false,
    retryLimit: 1,
    countsReplan: true,
  });
  assert.deepEqual(FAILURE_POLICY.CONTEXT_OVERFLOW, {
    route: "planner",
    countsAttempt: false,
    retryLimit: 0,
    countsReplan: true,
  });
  assert.deepEqual(FAILURE_POLICY.NO_PROGRESS, {
    route: "planner",
    countsAttempt: false,
    retryLimit: 0,
    countsReplan: true,
  });

  assert.deepEqual(FAILURE_POLICY.TOOL_DENIED, { route: "coder", countsAttempt: false, retryLimit: 1 });
  assert.deepEqual(FAILURE_POLICY.FLAKY_TEST, { route: "tester", countsAttempt: false, retryLimit: 0 });
  assert.deepEqual(FAILURE_POLICY.OUTPUT_TOO_LARGE, {
    route: "planner",
    countsAttempt: false,
    retryLimit: 1,
    countsReplan: true,
  });
  assert.deepEqual(FAILURE_POLICY.SCRIPT_FAILED, {
    route: "harness",
    countsAttempt: true,
    retryLimit: 1,
  });
  assert.deepEqual(FAILURE_POLICY.TEST_TAMPERED, { route: "harness", countsAttempt: false, retryLimit: 0, terminal: true });
  assert.deepEqual(FAILURE_POLICY.BUDGET_EXHAUSTED, {
    route: "harness",
    countsAttempt: false,
    retryLimit: 0,
    terminal: true,
  });
});

test("classifyVerifyFailure：能解析失败用例 → TEST_FAILED，否则 COMPILE_ERROR", () => {
  const base: VerifyResult = {
    command: "npm test",
    exitCode: 1,
    passed: false,
    failures: [],
    durationMs: 10,
  };
  assert.equal(classifyVerifyFailure(base), "COMPILE_ERROR");
  assert.equal(
    classifyVerifyFailure({ ...base, failures: [{ test: "add", message: "boom" }] }),
    "TEST_FAILED",
  );
});

test("decideAfterTest：通过且还有下一步 → code，并推进 cursor", () => {
  const decision = decideAfterTest(stateWith({ status: "testing" }), limits);
  assert.deepEqual(decision, { next: "code", cursor: 1 });
});

test("decideAfterTest：通过且是最后一步 → done", () => {
  const decision = decideAfterTest(stateWith({ status: "testing", cursor: 1 }), limits);
  assert.deepEqual(decision, { next: "done" });
});

test("decideAfterTest：失败且 attempts < 上限 → 回 code 重试", () => {
  const decision = decideAfterTest(
    stateWith({ status: "testing", attempts: 0, ...failedWith("TEST_FAILED") }),
    limits,
  );
  assert.deepEqual(decision, { next: "code", code: "TEST_FAILED" });
});

test("decideAfterTest：attempts 达上限且有 replans → 回 plan", () => {
  const decision = decideAfterTest(
    stateWith({ status: "testing", attempts: 2, replans: 0, ...failedWith("TEST_FAILED") }),
    limits,
  );
  assert.deepEqual(decision, { next: "plan", code: "TEST_FAILED" });
});

test("decideAfterTest：attempts 与 replans 都用尽 → failed，错误码原样保留", () => {
  const decision = decideAfterTest(
    stateWith({ status: "testing", attempts: 2, replans: 1, ...failedWith("COMPILE_ERROR") }),
    limits,
  );
  assert.deepEqual(decision, { next: "failed", code: "COMPILE_ERROR" });
});

test("decideAfterTest：TEST_TAMPERED / BUDGET_EXHAUSTED 立即终止", () => {
  for (const code of ["TEST_TAMPERED", "BUDGET_EXHAUSTED"] as const) {
    const decision: Decision = decideAfterTest(
      stateWith({ status: "testing", attempts: 0, replans: 0, ...failedWith(code) }),
      limits,
    );
    assert.deepEqual(decision, { next: "failed", code });
  }
});

test("计数器只增不减，且 replan 会重置当前步 attempts（保证终止）", () => {
  const start = stateWith({ status: "testing", attempts: 2, replans: 1 });
  assert.equal(bumpAttempt(start).attempts, 3);
  assert.equal(bumpAttempt(start).replans, 1);
  assert.equal(bumpReplan(start).replans, 2);
  assert.equal(bumpReplan(start).attempts, 2);

  const replanned = restartWithPlan(start, [
    { id: "step-9", kind: "feature", title: "重试", files: ["src/a.ts"], intent: "重试", estNewLines: 10 },
  ]);
  assert.equal(replanned.cursor, 0);
  assert.equal(replanned.attempts, 0);
  assert.equal(replanned.replans, 1, "restart 不动 replans，只由 bumpReplan 增加");
  assert.equal(replanned.status, "planning");

  const stepped = startStep(replanned, 0);
  assert.equal(stepped.status, "coding");
  assert.equal(stepped.cursor, 0);
  assert.equal(stepped.attempts, 0);
});

test("initialRunState：初始计数为 0，状态为 planning", () => {
  const state = stateWith({});
  assert.equal(state.status, "planning");
  assert.equal(state.cursor, 0);
  assert.equal(state.attempts, 0);
  assert.equal(state.replans, 0);
  assert.equal(state.lastFailure, undefined);
  assert.equal(state.terminatedReason, undefined);
});
