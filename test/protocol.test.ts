import test from "node:test";
import assert from "node:assert/strict";
import type { z } from "zod";

import {
  FAILURE_CODES,
  WARNING_CODES,
  codeResultSchema,
  editSchema,
  failureCodeSchema,
  planSchema,
  findAgentForbiddenFields,
  verifyResultSchema,
  warningCodeSchema,
} from "../src/protocol/schema.ts";

function parses<S extends z.ZodType>(schema: S, value: unknown, message?: string) {
  const result = schema.safeParse(value);
  assert.equal(result.success, true, message ?? JSON.stringify(result.error?.issues));
}

function rejects<S extends z.ZodType>(schema: S, value: unknown, message: string) {
  const result = schema.safeParse(value);
  assert.equal(result.success, false, message);
}

const validStep = {
  id: "step-1",
  kind: "feature",
  title: "给 add 增加溢出检查",
  files: ["src/math.ts"],
  intent: "避免整数相加静默溢出", estNewLines: 10,
};

const validPlan = {
  steps: [validStep],
  constraints: ["不改测试文件"],
  assumptions: ["仓库使用 node:test"],
};

test("Plan：合法计划通过", () => {
  parses(planSchema, validPlan);
});

test("Plan：四个步骤类型都接受", () => {
  for (const kind of ["bootstrap", "feature", "verify"] as const) {
    parses(planSchema, { ...validPlan, steps: [{ ...validStep, kind }] });
  }
  parses(planSchema, {
    ...validPlan,
    steps: [{ ...validStep, kind: "generate", files: [], command: ["python", "scripts/x.py"], outputs: ["data/x.jsonl"] }],
  });
});

test("Plan：strict 拒绝未知字段", () => {
  rejects(planSchema, { ...validPlan, extra: 1 }, "Plan 顶层未知字段应被拒绝");
  rejects(planSchema, { ...validPlan, steps: [{ ...validStep, owner: "x" }] }, "PlanStep 未知字段应被拒绝");
});

test("Plan：kind 只允许三类", () => {
  rejects(planSchema, { ...validPlan, steps: [{ ...validStep, kind: "refactor" }] }, "未知 kind 应被拒绝");
});

test("Plan：单步文件数上限 3", () => {
  parses(planSchema, { ...validPlan, steps: [{ ...validStep, files: ["a.ts", "b.ts", "c.ts"] }] });
  rejects(
    planSchema,
    { ...validPlan, steps: [{ ...validStep, files: ["a.ts", "b.ts", "c.ts", "d.ts"] }] },
    "4 个文件应被拒绝（§1.2 单步 ≤3）",
  );
});

test("Plan：generate 必须有 command 与 outputs，其他类型不许带", () => {
  rejects(
    planSchema,
    { ...validPlan, steps: [{ ...validStep, kind: "generate", files: [] }] },
    "generate 缺 command/outputs 应拒绝",
  );
  rejects(
    planSchema,
    { ...validPlan, steps: [{ ...validStep, command: ["python", "x.py"] }] },
    "feature 带 command 应拒绝",
  );
});

test("Plan：trustedRepo 只能人声明（agent 输出里出现即拦）", () => {
  assert.deepEqual(findAgentForbiddenFields({ steps: [{ id: "s", trustedRepo: true }] }), ["trustedRepo"]);
  assert.deepEqual(findAgentForbiddenFields({ steps: [{ id: "s" }] }), []);
});

test("Plan：步骤 id 不得重复", () => {
  rejects(
    planSchema,
    { ...validPlan, steps: [validStep, { ...validStep, kind: "verify" }] },
    "重复 id 应被拒绝",
  );
});

test("Plan：空计划被拒绝", () => {
  rejects(planSchema, { ...validPlan, steps: [] }, "至少要有一步");
});

test("Edit：replace 必须有 oldText", () => {
  parses(editSchema, { path: "a.ts", op: "replace", oldText: "x", newText: "y", reason: "修 bug" });
  rejects(editSchema, { path: "a.ts", op: "replace", newText: "y", reason: "修 bug" }, "replace 缺 oldText");
  rejects(editSchema, { path: "a.ts", op: "replace", oldText: "", newText: "y", reason: "修 bug" }, "replace 空 oldText");
});

test("Edit：create / delete 不接受 oldText", () => {
  parses(editSchema, { path: "a.ts", op: "create", newText: "x", reason: "新文件" });
  rejects(editSchema, { path: "a.ts", op: "create", oldText: "x", newText: "y", reason: "新文件" }, "create 不该有 oldText");

  parses(editSchema, { path: "a.ts", op: "delete", reason: "删文件" });
  rejects(editSchema, { path: "a.ts", op: "delete", oldText: "x", reason: "删文件" }, "delete 不该有 oldText");
  rejects(editSchema, { path: "a.ts", op: "delete", newText: "x", reason: "删文件" }, "delete 不该有 newText");
});

test("Edit：op 只允许三种", () => {
  rejects(editSchema, { path: "a.ts", op: "rename", reason: "x" }, "未知 op 应被拒绝");
});

test("Edit：路径不能为空", () => {
  rejects(editSchema, { path: "", op: "delete", reason: "x" }, "空路径应被拒绝");
});

test("CodeResult：无改动但要求补信息是合法输出", () => {
  parses(codeResultSchema, { edits: [], needMoreInfo: "需要看 src/db.ts" });
});

test("CodeResult：needMoreInfo 不能是空串", () => {
  rejects(codeResultSchema, { edits: [], needMoreInfo: "" }, "空串等价于没填，应被拒绝");
});

test("CodeResult：strict 拒绝未知字段", () => {
  rejects(codeResultSchema, { edits: [], notes: "x" }, "未知字段应被拒绝");
});

test("VerifyResult：合法结果通过", () => {
  parses(verifyResultSchema, {
    command: "npm test",
    exitCode: 1,
    passed: false,
    failures: [{ test: "add 溢出", message: "expected 0 to be 1" }],
    durationMs: 1830,
  });
});

test("VerifyResult：durationMs 不能为负", () => {
  rejects(
    verifyResultSchema,
    { command: "npm test", exitCode: 0, passed: true, failures: [], durationMs: -1 },
    "负耗时应被拒绝",
  );
});

test("VerifyResult：strict 拒绝未知字段", () => {
  rejects(
    verifyResultSchema,
    { command: "npm test", exitCode: 0, passed: true, failures: [], durationMs: 1, stdout: "..." },
    "未知字段应被拒绝",
  );
});

test("FailureCode：与 §7 的 15 个错误码完全一致", () => {
  const expected = [
    "TEST_FAILED",
    "COMPILE_ERROR",
    "SCHEMA_VIOLATION",
    "INFO_INSUFFICIENT",
    "PATCH_CONFLICT",
    "TOOL_DENIED",
    "CONTEXT_OVERFLOW",
    "NO_PROGRESS",
    "FLAKY_TEST",
    "INVALID_TEST",
    "TEST_TAMPERED",
    "STRUCTURED_OUTPUT_UNSUPPORTED",
    "SCRIPT_FAILED",
    "OUTPUT_TOO_LARGE",
    "BUDGET_EXHAUSTED",
  ];
  assert.deepEqual([...FAILURE_CODES].sort(), [...expected].sort());
  for (const code of expected) {
    parses(failureCodeSchema, code);
  }
  rejects(failureCodeSchema, "TEST_TIMEOUT", "未定义错误码应被拒绝");
  rejects(failureCodeSchema, "test_failed", "错误码大小写敏感");
});

test("WarningCode：与 §7 完全一致，且不得混入 FailureCode", () => {
  assert.deepEqual([...WARNING_CODES].sort(), [
    "MODEL_DOWNGRADED",
    "NETWORK_ISOLATION_UNAVAILABLE",
    "SELFCHECK_UNSUPPORTED",
  ]);
  for (const code of WARNING_CODES) parses(warningCodeSchema, code);
  rejects(warningCodeSchema, "TEST_FAILED", "失败码不是告警码");
  for (const code of WARNING_CODES) {
    assert.equal(
      (FAILURE_CODES as readonly string[]).includes(code),
      false,
      `${code} 不得出现在 FailureCode 里`,
    );
  }
});

test("Plan：estNewLines 必填，且决定单步文件数上限", () => {
  const { estNewLines, ...withoutEst } = validStep;
  rejects(planSchema, { ...validPlan, steps: [withoutEst] }, "缺 estNewLines 应拒绝");
  parses(planSchema, { ...validPlan, steps: [{ ...validStep, estNewLines: 60, files: ["a.ts", "b.ts"] }] });
  rejects(
    planSchema,
    { ...validPlan, steps: [{ ...validStep, estNewLines: 61, files: ["a.ts", "b.ts"] }] },
    ">60 行时只能 1 个文件",
  );
});

test("Edit：append 只能追加（无 oldText，必须有 newText）", () => {
  parses(editSchema, { path: "a.ts", op: "append", newText: "下一段", reason: "分步写" });
  rejects(editSchema, { path: "a.ts", op: "append", reason: "缺 newText" }, "append 缺 newText");
  rejects(
    editSchema,
    { path: "a.ts", op: "append", oldText: "x", newText: "y", reason: "带 oldText" },
    "append 不得带 oldText",
  );
});

test("Edit：lineStart/lineEnd 必须成对、顺序正确、仅限 replace", () => {
  parses(editSchema, { path: "a.ts", op: "replace", lineStart: 1, lineEnd: 2, newText: "x", reason: "按行" });
  rejects(editSchema, { path: "a.ts", op: "replace", lineStart: 1, newText: "x", reason: "缺 end" }, "必须成对");
  rejects(editSchema, { path: "a.ts", op: "replace", lineStart: 3, lineEnd: 2, newText: "x", reason: "反序" }, "start>end");
  rejects(editSchema, { path: "a.ts", op: "append", lineStart: 1, lineEnd: 2, newText: "x", reason: "非 replace" }, "仅 replace");
});

test("CodeResult：authorize 最多 3 个路径", () => {
  parses(codeResultSchema, { edits: [], authorize: ["a.ts", "b.ts", "c.ts"] });
  rejects(codeResultSchema, { edits: [], authorize: ["a", "b", "c", "d"] }, "超过 3 个应拒绝");
});
