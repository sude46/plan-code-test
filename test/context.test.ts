import test from "node:test";
import assert from "node:assert/strict";

import {
  BUDGETS,
  ContextOverflowError,
  countTokens,
  fitContext,
  trimEvent,
  type ContextPart,
} from "../src/context/tokens.ts";

test("countTokens：按 ceil(length / 3.5) 估算，中文按字符数算", () => {
  assert.equal(countTokens(""), 0);
  assert.equal(countTokens("a"), 1);
  assert.equal(countTokens("abc"), 1);
  assert.equal(countTokens("a".repeat(35)), 10);
  assert.equal(countTokens("a".repeat(36)), 11);
  assert.equal(countTokens("中文测试"), 2);
});

test("预算：与设计 §1.1 一致", () => {
  assert.deepEqual(BUDGETS, { planner: 12000, coder: 14000, tester: 4000, system: 2000 });
  const total = BUDGETS.planner + BUDGETS.coder + BUDGETS.tester + BUDGETS.system;
  assert.equal(total, 32000);
});

test("fitContext：不超预算时全部保留，不标记截断", () => {
  const parts: ContextPart[] = [
    { id: "task", kind: "task", text: "修复 bug" },
    { id: "tree", kind: "fileTree", text: "src/a.ts" },
  ];
  const result = fitContext(parts, 1000);
  assert.equal(result.trimmed, false);
  assert.deepEqual(result.kept.map((p) => p.id), ["task", "tree"]);
  assert.deepEqual(result.dropped, []);
  assert.equal(result.beforeTokens, result.afterTokens);
});

test("fitContext：超预算先丢最低优先级（相邻文件 → 文件树）", () => {
  const parts: ContextPart[] = [
    { id: "adjacent", kind: "adjacent", text: "a".repeat(350) },
    { id: "tree", kind: "fileTree", text: "b".repeat(350) },
    { id: "task", kind: "task", text: "c".repeat(35) },
  ];
  const result = fitContext(parts, 200);
  assert.deepEqual(result.kept.map((p) => p.id), ["task", "tree"]);
  assert.deepEqual(result.dropped.map((p) => p.id), ["adjacent"]);
  assert.ok(result.afterTokens <= 200);
});

test("fitContext：任务描述永远不被丢掉", () => {
  const parts: ContextPart[] = [
    { id: "task", kind: "task", text: "x".repeat(350) },
    { id: "tree", kind: "fileTree", text: "y".repeat(350) },
  ];
  const result = fitContext(parts, 120);
  assert.deepEqual(result.kept.map((p) => p.id), ["task"]);
  assert.deepEqual(result.dropped.map((p) => p.id), ["tree"]);
});

test("fitContext：放不下的部分按剩余预算硬截断，且截断后不超预算", () => {
  const parts: ContextPart[] = [
    { id: "task", kind: "task", text: "t".repeat(35) }, // 10 tok
    { id: "target", kind: "targetFile", text: "z".repeat(3500) }, // 1000 tok
  ];
  const result = fitContext(parts, 100);
  assert.equal(result.trimmed, true);
  assert.equal(result.kept.length, 2);
  assert.equal(result.kept[1]?.id, "target");
  assert.ok((result.kept[1]?.text.length ?? 0) > 0);
  assert.ok(result.afterTokens <= 100);
  assert.ok(result.afterTokens > 10, "应尽量填满预算，而不是直接丢弃");
});

test("fitContext：同一优先级内保持输入顺序", () => {
  const parts: ContextPart[] = [
    { id: "t2", kind: "targetFile", text: "2222" },
    { id: "t1", kind: "targetFile", text: "1111" },
  ];
  const result = fitContext(parts, 1000);
  assert.deepEqual(result.kept.map((p) => p.id), ["t2", "t1"]);
});

test("fitContext：任务描述单独就超预算 → ContextOverflowError（CONTEXT_OVERFLOW）", () => {
  const parts: ContextPart[] = [{ id: "task", kind: "task", text: "x".repeat(3500) }];
  assert.throws(
    () => fitContext(parts, 100),
    (error: unknown) =>
      error instanceof ContextOverflowError && error.code === "CONTEXT_OVERFLOW",
    "任务描述不可裁剪，放不下必须报 CONTEXT_OVERFLOW",
  );
});

test("trimEvent：超预算时给出 before/after/dropped，未截断返回 undefined", () => {
  const parts: ContextPart[] = [
    { id: "task", kind: "task", text: "x".repeat(35) },
    { id: "adjacent", kind: "adjacent", text: "y".repeat(3500) },
  ];
  const result = fitContext(parts, 50);
  const event = trimEvent("coder", result);
  assert.equal(event?.type, "context_trimmed");
  assert.equal(event?.data.role, "coder");
  assert.equal(event?.data.beforeTokens, result.beforeTokens);
  assert.equal(event?.data.afterTokens, result.afterTokens);
  assert.deepEqual(event?.data.dropped, ["adjacent"]);

  const untouched = fitContext([{ id: "task", kind: "task", text: "x" }], 50);
  assert.equal(trimEvent("coder", untouched), undefined);
});
