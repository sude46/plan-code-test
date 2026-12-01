import test from "node:test";
import assert from "node:assert/strict";

import { parseJson, textOf } from "../src/roles/chat.ts";

test("parseJson：纯 JSON 对象", () => {
  assert.deepEqual(parseJson('{"steps":[]}'), { steps: [] });
});

test("parseJson：去掉 ```json 围栏", () => {
  assert.deepEqual(parseJson('```json\n{"edits":[]}\n```'), { edits: [] });
});

test("parseJson：容忍前后解释文字，只取最外层对象", () => {
  assert.deepEqual(parseJson('好的，结果如下：\n{"a":1}\n完成。'), { a: 1 });
});

test("parseJson：没有对象时明确报错，不返回空对象", () => {
  assert.throws(() => parseJson("我觉得应该改 src/a.ts"), /找不到 JSON 对象/);
});

test("textOf：兼容字符串与内容块数组", () => {
  assert.equal(textOf({ content: "abc" }), "abc");
  assert.equal(textOf({ content: [{ text: "a" }, { text: "b" }] }), "ab");
  assert.equal(textOf(undefined), "");
});

test("sanitizePlan：清掉非 generate 步骤里的空 command/outputs", async () => {
  const { sanitizePlan } = await import("../src/roles/chat.ts");
  const raw = { steps: [{ id: "s", kind: "feature", command: [], outputs: [], files: [], title: "t", intent: "i", estNewLines: 1 }] };
  const clean = sanitizePlan(raw) as { steps: Array<Record<string, unknown>> };
  assert.equal("command" in clean.steps[0]!, false);
  assert.equal("outputs" in clean.steps[0]!, false);
  const withCommand = { steps: [{ id: "s", kind: "feature", command: ["python", "x.py"], files: [], title: "t", intent: "i", estNewLines: 1 }] };
  const cleaned = sanitizePlan(withCommand) as { steps: Array<Record<string, unknown>> };
  assert.equal("command" in cleaned.steps[0]!, false);
});

const PLANNER_INPUT = {
  task: "修复 decide 的签名",
  repoPath: "/repo",
  inventory: {
    files: [
      {
        path: "src/ReviewService.java",
        lines: 10,
        symbols: ["ReviewService"],
        references: [],
        signatures: ["public CreatorVideo decide(Actor actor, long id)"],
        testPatterns: [],
      },
    ],
    truncated: false,
    testFiles: [],
    testFileCount: 0,
    hasTests: false,
    buildConfigs: [],
    schemas: [],
    verifyCandidates: [],
    totals: { files: 1, scanned: 1, tokensEstimate: 0 },
  },
  failure: { code: "INFO_INSUFFICIENT", summary: "需要确认 decide 的签名" },
};

test("planner 调查阶段：提示里带任务、候选文件和失败上下文", async () => {
  const { buildInvestigationPrompt } = await import("../src/roles/chat.ts");
  const text = buildInvestigationPrompt(PLANNER_INPUT);
  assert.match(text, /修复 decide 的签名/);
  assert.match(text, /src\/ReviewService\.java/);
  assert.match(text, /INFO_INSUFFICIENT/);
  assert.match(text, /只读工具/);
});

test("planner 提示：调查笔记进入最终计划提示", async () => {
  const { buildPlannerPrompt } = await import("../src/roles/chat.ts");
  const text = buildPlannerPrompt(PLANNER_INPUT, "调查笔记：decide 存在，NotificationService 依赖它");
  assert.match(text, /调查笔记：decide 存在/);
  assert.match(text, /src\/ReviewService\.java/);
});

test("planner 系统提示：基线绿时要求 bootstrap 覆盖新行为", async () => {
  const { buildPlannerSystemPrompt } = await import("../src/roles/chat.ts");
  const text = buildPlannerSystemPrompt(8);
  assert.match(text, /基线测试必须是绿的/u);
  assert.match(text, /现有测试只能证明/u);
  assert.match(text, /即使已有测试也要排 bootstrap/u);
  assert.match(text, /现有测试全绿不等于覆盖新行为/u);
  assert.match(text, /数据任务优先测解析\/转换函数/u);
  assert.match(text, /verify 命令会实际收集/u);
  assert.match(text, /用户名\/邮箱\/ID 必须唯一/u);
  assert.match(text, /include_router prefix \+ router path/u);
  assert.match(text, /main\.py \/ api\/v1\/__init__\.py 必须出现/u);
  assert.match(text, /跨文件契约（路由路径/u);
  assert.match(text, /每一项都是一条完整命令/u);
  assert.match(text, /只断言任务描述里明确的行为/u);
  assert.match(text, /复用项目现有输入格式/u);
  assert.match(text, /同一个 feature 步/u);
  assert.match(text, /provides\/consumes/u);
});

test("planner 提示：工件画像进入最终计划提示", async () => {
  const { buildPlannerPrompt } = await import("../src/roles/chat.ts");
  const text = buildPlannerPrompt({
    ...PLANNER_INPUT,
    inventory: {
      ...PLANNER_INPUT.inventory,
      artifacts: [
        { path: "data/page.html", kind: "html", excerpt: "class：skill-name×16, skill-desc×16" },
      ],
    },
  });
  assert.match(text, /data\/page\.html/);
  assert.match(text, /skill-name×16/);
});

test("toolLoopOutcome：已落盘时 needMoreInfo 不再终止本步", async () => {
  const { toolLoopOutcome } = await import("../src/roles/chat.ts");
  assert.deepEqual(toolLoopOutcome(0, "缺少业务规则"), {
    done: true,
    needMoreInfo: "缺少业务规则",
  });
  assert.deepEqual(toolLoopOutcome(2, "本步无需改动"), { done: true });
  assert.deepEqual(toolLoopOutcome(0, undefined), { done: true });
});

test("coder tool loop 提示：带 schema、模板、observation 和工具说明", async () => {
  const { buildToolCoderPrompt } = await import("../src/roles/chat.ts");
  const text = buildToolCoderPrompt(
    {
      task: "修 add",
      repoPath: "/repo",
      step: {
        id: "s",
        kind: "feature",
        title: "修 add",
        files: ["src/a.ts"],
        intent: "让 add 正确",
        estNewLines: 10,
      },
      constraints: ["不改测试"],
      attempt: 1,
      isContinuation: true,
      repoFiles: ["src/a.ts"],
      schemaIndex: "notification(id, created_at)",
      dataIndex: "data/page.html（html）: class：skill-name×5",
      repoNotes: "- src/a.ts（10 行，已读 2 次）",
      bootstrapTemplate: { path: "test/a.test.ts", content: "class ATest {}" },
      contracts: [{ name: "TransferService.create", definition: "async create()", stepId: "s" }],
    },
    "上一轮测试失败：expected 5 but was 6",
  );
  assert.match(text, /notification\(id, created_at\)/);
  assert.match(text, /skill-name×5/);
  assert.match(text, /src\/a\.ts（10 行，已读 2 次）/);
  assert.match(text, /test\/a\.test\.ts/);
  assert.match(text, /expected 5 but was 6/);
  assert.match(text, /apply_edit/);
  assert.match(text, /run_check/);
  assert.match(text, /不要重建整个文件/);
  assert.match(text, /同一 pattern 不要重复 grep/);
  assert.match(text, /现有测试全绿只证明没回归/u);
  assert.match(text, /必须让覆盖该行为的测试变绿/u);
  assert.match(text, /新建文件必须用 op=create/u);
  assert.match(text, /TransferService\.create/u);
  assert.match(text, /authorize 申请修改它/u);
  assert.match(text, /加密存储（随机 IV）/u);
  assert.match(text, /不要用 needMoreInfo 表示代码或测试问题/u);
  assert.match(text, /不要用 session\.query\(\)/u);
});

test("coder 提示：bootstrap 步骤要求先读现有输入格式", async () => {
  const { buildToolCoderPrompt } = await import("../src/roles/chat.ts");
  const text = buildToolCoderPrompt({
    task: "从 CSV 导入交易",
    repoPath: "/repo",
    step: {
      id: "s",
      kind: "bootstrap",
      title: "写导入测试",
      files: ["test/import.test.ts"],
      intent: "覆盖导入后的余额",
      estNewLines: 10,
    },
    constraints: [],
    attempt: 1,
    repoFiles: ["test/import.test.ts"],
  });
  assert.match(text, /复用项目真实格式/);
  assert.match(text, /只断言任务明确要求的行为/);
});

test("debugger 提示：包含失败用例、前序文件与输出", async () => {
  const { buildDebuggerPrompt } = await import("../src/roles/chat.ts");
  const text = buildDebuggerPrompt({
    task: "修 add",
    repoPath: "/repo",
    step: {
      id: "s",
      kind: "feature",
      title: "修 add",
      files: ["src/b.ts"],
      intent: "让测试通过",
      estNewLines: 5,
    },
    failure: {
      code: "TEST_FAILED",
      failures: [{ test: "test/add.test.ts", message: "1 != 2" }],
      output: "assert 1 == 2",
    },
    changedFiles: ["src/a.ts"],
    currentFiles: ["src/b.ts"],
    repoFiles: ["src/a.ts", "src/b.ts"],
  });
  assert.match(text, /test\/add\.test\.ts/);
  assert.match(text, /src\/a\.ts/);
  assert.match(text, /assert 1 == 2/);
});

test("repeatedReadNotice：第二次整文件读取不再回传全文", async () => {
  const { repeatedReadNotice } = await import("../src/roles/chat.ts");
  const text = repeatedReadNotice("src/a.ts", 120, 2);
  assert.match(text, /已读第 2 次/);
  assert.match(text, /120 行/);
  assert.match(text, /不要重复读整文件/);
});

test("trimAgentHistory：保留 system/初始 human，裁剪点避开孤立 tool", async () => {
  const { trimAgentHistory } = await import("../src/roles/chat.ts");
  const make = (type: string) => ({ getType: () => type });
  const messages = [make("system"), make("human")];
  for (let index = 0; index < 20; index += 1) {
    messages.push(make("ai"), make("tool"));
  }
  const trimmed = trimAgentHistory(messages, 5);
  assert.equal(trimmed[0]?.getType(), "system");
  assert.equal(trimmed[1]?.getType(), "human");
  assert.notEqual(trimmed[2]?.getType(), "tool");
  assert.ok(trimmed.length <= 8);
});

test("planner 提示：OUTPUT_TOO_LARGE 要求拆分/append", async () => {
  const { buildPlannerPrompt } = await import("../src/roles/chat.ts");
  const text = buildPlannerPrompt({
    ...PLANNER_INPUT,
    failure: { code: "OUTPUT_TOO_LARGE", summary: "单次 edits 超过 8000 字符" },
  });
  assert.match(text, /拆成更多小步/);
  assert.match(text, /append/);
});

test("renderRepoIntelligence：签名、调用方、测试脚手架进入 planner 文本", async () => {
  const { renderRepoIntelligence } = await import("../src/roles/chat.ts");
  const text = renderRepoIntelligence({
    files: [
      {
        path: "src/review.ts",
        lines: 10,
        symbols: ["decide"],
        references: ["test/review.test.ts"],
        signatures: ["export function decide(id: number): boolean"],
        testPatterns: [],
      },
      {
        path: "test/review.test.ts",
        lines: 10,
        symbols: [],
        references: [],
        signatures: [],
        testPatterns: ["@BeforeEach setUp"],
      },
    ],
    truncated: false,
    testFiles: ["test/review.test.ts"],
    testFileCount: 1,
    hasTests: true,
    buildConfigs: [],
    schemas: [{ path: "db/migration/V17__notifications.sql", excerpt: "notification(id, created_at)" }],
    verifyCandidates: [],
    totals: { files: 2, scanned: 2, tokensEstimate: 0 },
  });
  assert.match(text, /decide\(id: number\): boolean/);
  assert.match(text, /callers: test\/review\.test\.ts/);
  assert.match(text, /@BeforeEach/);
  assert.match(text, /notification\(id, created_at\)/);
});

test("formatFailures：把断言消息一起回传", async () => {
  const { formatFailures } = await import("../src/roles/chat.ts");
  const text = formatFailures([
    { test: "tests/t.py::test_a", message: "assert 1 == 2" },
    { test: "tests/t.py::test_b", message: "" },
  ]);
  assert.match(text, /test_a：assert 1 == 2/);
  assert.match(text, /test_b/);
});
