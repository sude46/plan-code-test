/**
 * 真实模型适配器（docs/02-design.md §9.3，决策见 03-decisions.md）
 *
 * - planner：thinking + jsonMode，无工具
 * - coder：两段式。阶段 1 只读工具（non-thinking），阶段 2 不带工具、jsonMode 出 edits
 * - tester：不调模型
 */
import { ChatOpenAI } from "@langchain/openai";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";

import { resolveApiKey, type Config, type ModelConfig } from "../config.ts";
import type { CodeResult, DebugResult, Plan, PlanStep, TestReviewResult } from "../protocol/schema.ts";
import { codeResultSchema, debugResultSchema, planSchema, testReviewSchema } from "../protocol/schema.ts";
import { parseCodeBlocks } from "../protocol/blocks.ts";
import { recordUsage } from "./usage.ts";
import { listFilesTool, readFileTool, grepTool } from "../tools/fs.ts";
import { isTestFile } from "../tools/guard.ts";
import { findSymbols } from "../context/signatures.ts";
import { renderArtifactIndex } from "../context/artifacts.ts";
import { renderSchemaIndex } from "../context/schema.ts";
import { ReadBudget } from "../context/read-budget.ts";
import { BudgetExceededError, assertBudget } from "./budget.ts";
import { withModelRetry } from "./retry.ts";
import type {
  Coder,
  CoderInput,
  CoderSession,
  DebugInput,
  Debugger,
  Planner,
  PlannerInput,
  Reviewer,
  TestReviewInput,
} from "./types.ts";

const MAX_STRUCTURED_RETRIES = 2;

export interface ChatRoles {
  planner: Planner;
  coder: Coder;
  debugger: Debugger;
  reviewer: Reviewer;
}

export async function createChatRoles(config: Config, env: NodeJS.ProcessEnv): Promise<ChatRoles> {
  const plannerModel = requireModel(config, "planner");
  const coderModel = requireModel(config, "coder");
  const plannerKey = await resolveApiKey(config, "planner", env);
  const coderKey = await resolveApiKey(config, "coder", env);

  return {
    planner: createPlanner(plannerModel, plannerKey),
    coder: createCoder(coderModel, coderKey),
    // 失败定位用 planner 模型（pro）：只在失败重试前调用一次，成本可控。
    debugger: createDebugger(plannerModel, plannerKey),
    reviewer: createReviewer(plannerModel, plannerKey),
  };
}

export function buildInvestigationPrompt(input: PlannerInput): string {
  return [
    `任务：${input.task}`,
    `仓库：${input.repoPath}`,
    `文件数：${input.inventory.totals.files}；测试文件数：${input.inventory.testFileCount}`,
    `相关文件（按任务相关性排序）：`,
    ...input.inventory.files.slice(0, 40).map((file) => `- ${file.path}`),
    input.failure !== undefined
      ? `上一轮失败：${input.failure.code}${input.failure.summary ? `（${input.failure.summary}）` : ""}`
      : "",
    input.completed !== undefined && input.completed.length > 0
      ? `已完成：${input.completed.join("；")}`
      : "",
    "请用只读工具确认：真正要改的文件、调用链（谁依赖谁）、现有测试脚手架。",
    "只输出调查笔记，不要输出计划 JSON。",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

async function investigate(
  model: ModelConfig,
  apiKey: string | undefined,
  input: PlannerInput,
): Promise<string> {
  if (input.inventory.files.length === 0) return "";
  assertBudget(input.budget);
  const files = input.inventory.files.map((file) => file.path);
  let toolCalls = 0;
  const guard = <T>(fn: () => Promise<T>): Promise<T | string> => {
    assertBudget(input.budget);
    if (toolCalls >= 6) return Promise.resolve("工具调用次数已达上限（6）");
    toolCalls += 1;
    return fn();
  };

  const readFile = tool(
    async (args: { path: string }) => guard(async () => {
      const result = await readFileTool({ repoRoot: input.repoPath, path: args.path, numbered: true });
      return result.content;
    }),
    {
      name: "read_file",
      description: "读取仓库内一个文件（带行号，便于按行修改）",
      schema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  );

  const listFiles = tool(async () => guard(async () => {
    const result = await listFilesTool({ repoRoot: input.repoPath });
    return result.files.slice(0, 500).join("\n");
  }), {
    name: "list_files",
    description: "列出仓库内文件（相对路径）",
    schema: { type: "object", properties: {} },
  });

  const grep = tool(
    async (args: { pattern: string }) => guard(async () => {
      const result = await grepTool({ repoRoot: input.repoPath, pattern: args.pattern, maxMatches: 50 });
      return result.matches.map((match) => `${match.path}:${match.line}: ${match.text}`).join("\n");
    }),
    {
      name: "grep",
      description: "按正则搜索仓库内容，返回 路径:行号: 内容",
      schema: {
        type: "object",
        properties: { pattern: { type: "string" } },
        required: ["pattern"],
      },
    },
  );

  const findSymbol = tool(
    async (args: { query: string }) => guard(async () => {
      const matches = await findSymbols(input.repoPath, files, args.query, 30);
      return matches.length === 0
        ? "（没有匹配的签名）"
        : matches.map((match) => `${match.path}: ${match.signature}`).join("\n");
    }),
    {
      name: "find_symbol",
      description: "按类名/方法名查签名（参数、返回类型）；传类名返回该类的全部方法",
      schema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    },
  );

  try {
    const toolModel: ModelConfig = { ...model, thinking: false, reasoningEffort: undefined };
    const chat = makeChat(toolModel, apiKey, false);
    const agent = createReactAgent({ llm: chat, tools: [readFile, listFiles, grep, findSymbol] });
    const result = await withModelRetry(() =>
      agent.invoke({
        messages: [
          new SystemMessage(
            "你是仓库调查器。只用只读工具；不要修改任何文件。最多 6 次工具调用。只输出调查笔记。",
          ),
          new HumanMessage(buildInvestigationPrompt(input)),
        ],
      }),
      { beforeAttempt: () => assertBudget(input.budget) },
    );
    const messages = (result as { messages?: unknown[] }).messages ?? [];
    for (const message of messages) {
      if ((message as { usage_metadata?: unknown }).usage_metadata !== undefined) {
        recordUsage(message, model.model ?? "unknown");
      }
    }
    return textOf(messages.at(-1)).slice(0, 5000);
  } catch (error) {
    if (error instanceof BudgetExceededError) throw error;
    // 调查是增强项；模型/工具不可用时退回静态 inventory，不阻断 run。
    return "";
  }
}

export function buildPlannerSystemPrompt(maxSteps: number | undefined): string {
  return [
    "你是规划器。只输出一个 JSON 对象，不要解释，不要 Markdown。",
    `JSON 结构：{"steps":[{"id":"step-1","kind":"bootstrap|feature|verify|generate","title":"...","files":["相对路径"],"intent":"...","estNewLines":20,"provides":[{"name":"TransferService.create","definition":"async create(user_id, payload) -> Transfer"}],"consumes":["..."],"verify":["命令"],"command":["python","scripts/x.py"],"outputs":["data/x.jsonl"],"network":false}],"constraints":["..."],"assumptions":["..."]}`,
    "规则：单步最多 3 个文件；文件必须来自 inventory 的文件清单；最后一步用 verify 跑验收命令。",
    "重要：feature/verify 阶段测试文件只读，files 里不要放测试文件（test/、*.test.*、__tests__/、spec/）；需要补测试时只能排 bootstrap 步骤。",
    "基线测试必须是绿的，所以现有测试只能证明“没回归”，不能证明新增/修改的行为。任务新增或修改可观察行为、API、数据契约，或修未覆盖的缺陷时，即使已有测试也要排 bootstrap；纯重构可以不排。",
    "bootstrap 步骤只能“新建”测试文件（路径必须尚不存在），不能修改已有测试；只有当已有测试确实断言了目标新行为（能在改动前红、改动后绿）时才跳过 bootstrap；现有测试全绿不等于覆盖新行为。",
    "bootstrap 测试要断言任务可见行为，并且能在 generate 之前运行；数据任务优先测解析/转换函数或样本输入，不要测尚未生成的最终产物。",
    "bootstrap 测试必须放在现有 verify 命令会实际收集的目录/命名下；如果验收只跑 tests/integration，不要把新测试写到 tests/unit。",
    "bootstrap 测试使用的用户名/邮箱/ID 必须唯一（可带 runId/时间戳），不要复用现有测试的固定账号，避免全量验收时 UNIQUE 冲突。",
    "bootstrap/集成测试里的 URL 必须从 main.py 的 include_router prefix + router path 推导，或从现有测试确认；不要猜路径，也不要新建别名。",
    "每个 bootstrap 的 intent 要写清覆盖哪条任务要求；不要写只断言现状的测试。",
    "如果任务需要新建生产类/表/接口：先排 feature 步骤创建最小 skeleton（空类/接口/迁移），让新测试可以编译；再排 bootstrap 测试；最后排实现。不要先写引用尚不存在类的测试。",
    "只有最后一个 feature 步骤（后面没有别的 feature）才带目标测试 verify；中间 feature 步骤不要带需要后续步骤才能通过的目标测试，否则会提前失败。最后一个 feature 或独立 verify 步负责最终验收。",
    "每个步骤必须填 estNewLines（预估新增行数）：≤60 时 files 最多 3 个；>60 时 files 最多 1 个且必须拆步（骨架 → 函数 → 错误处理 → 主流程）。",
    `计划总步数不能超过 maxSteps（当前 ${maxSteps ?? 8}）；步骤过多时先合并/压缩，再输出。`,
    "新建大文件建议先 skeleton 再 append；小文件允许一步写完。不要为了拆分而把步数堆高。",
    "generate 步骤：command 是 argv 数组（不走 shell），outputs 是允许变化的路径；优先用项目已有命令（Makefile target / package script / scripts/*.py），确实没有才排新脚本。network 默认 false。",
    "新增 API router 时，注册它的 main.py / api/v1/__init__.py 必须出现在同一步或紧接步骤的 files 里；不要只创建 router 文件而不注册。",
    "verify 数组的每一项都是一条完整命令（可以包含 KEY=VALUE、&&、参数）；不要把一条命令拆成多个数组元素，也不要用 env/true 这类恒真命令充当验收。",
    "bootstrap 测试只断言任务描述里明确的行为；不要新增任务没要求的场景或约束（例如额外的对象切换、并发、性能）。",
    "bootstrap 测试必须复用项目现有输入格式：先读 parser/schema/现有测试，再决定列名、请求体字段、文件结构；不要自创格式。",
    "跨文件契约（路由路径、请求/响应字段名、函数签名、表名/列名、事件名）必须在第一处出现的 intent 里写死；后续步骤按同一名字实现，不要各步自行改名。",
    "跨文件契约用 provides/consumes 声明：provides 是 [{name,definition}]（签名/路由/表列/事件名），consumes 是 name 列表；同一 name 全计划只能有一个 definition，consumer 必须在 provider 同一步或之后。",
    "同一原子功能的 repository/service/api/model 变更尽量放在同一个 feature 步（≤3 文件）一起验收；拆成多步时，前面的 feature 步不会被单独验收，错误会推迟到最后一步。",
    "alembic 项目里新建 models/*.py 时，必须在计划中排 alembic/versions 迁移文件；不要只改模型不建迁移。",
  ].join("\n");
}

function createPlanner(model: ModelConfig, apiKey: string | undefined): Planner {
  return {
    async plan(input: PlannerInput): Promise<Plan> {
      // 先让 planner 自己用只读工具调查仓库；失败就退回静态 inventory。
      const investigation = await investigate(model, apiKey, input);
      const chat = makeChat(model, apiKey, true);
      const system = buildPlannerSystemPrompt(input.maxSteps);
      const user = buildPlannerPrompt(input, investigation);
      assertBudget(input.budget);
      return invokeStructured(chat, system, user, {
        parse: (value: unknown) => planSchema.parse(sanitizePlan(value)),
      }, model.model ?? "unknown", () => assertBudget(input.budget));
    },
  };
}

function createDebugger(model: ModelConfig, apiKey: string | undefined): Debugger {
  return {
    async diagnose(input: DebugInput): Promise<DebugResult> {
      const chat = makeChat(model, apiKey, true);
      const system = [
        "你是失败定位器。只输出一个 JSON 对象，不要解释，不要 Markdown。",
        'JSON 结构：{"suspectFiles":["相对路径"],"reasoning":"..."}',
        "根据失败输出、traceback、测试名和已改文件，找出最可能需要修改的文件（最多 5 个）。",
        "优先级：traceback 中出现的文件 > 前序步骤已改文件 > 调用链上下游；不要建议修改测试文件。",
        "suspectFiles 必须是仓库内的相对路径；没有把握时给最可能的 1-3 个。",
      ].join("\n");
      return invokeStructured(
        chat,
        system,
        buildDebuggerPrompt(input),
        { parse: (value: unknown) => debugResultSchema.parse(value) },
        model.model ?? "unknown",
        input.budget === undefined ? undefined : () => assertBudget(input.budget),
      );
    },
  };
}

export function buildDebuggerPrompt(input: DebugInput): string {
  const failures = (input.failure.failures ?? [])
    .slice(0, 10)
    .map((failure) => `- ${failure.test}${failure.message ? `：${failure.message}` : ""}`);
  return [
    `任务：${input.task}`,
    `当前步骤：${input.step.id} ${input.step.title}（${input.step.kind}）`,
    `意图：${input.step.intent}`,
    `当前授权文件：${input.currentFiles.join(", ") || "（无）"}`,
    `前序已改文件：${input.changedFiles.join(", ") || "（无）"}`,
    `失败码：${input.failure.code}`,
    input.failure.message ? `失败信息：${input.failure.message}` : "",
    failures.length > 0 ? `失败用例：\n${failures.join("\n")}` : "",
    input.failure.output ? `失败输出（截断）：\n${truncate(input.failure.output, 5000)}` : "",
    `仓库文件（最多 100 条）：\n${input.repoFiles.slice(0, 100).join("\n") || "（无）"}`,
    "只输出 JSON。",
  ]
    .filter((line) => line !== "")
    .join("\n\n");
}

export function buildTestReviewPrompt(input: TestReviewInput): string {
  return [
    `任务：${input.task}`,
    `当前步骤：${input.step.id} ${input.step.title}（${input.step.kind}）`,
    `意图：${input.step.intent}`,
    "新增测试文件：",
    ...input.testFiles.map((file) => `--- ${file.path} ---\n${truncate(file.content, 6000)}`),
    "只输出 JSON。",
  ].join("\n\n");
}

function createReviewer(model: ModelConfig, apiKey: string | undefined): Reviewer {
  return {
    async review(input: TestReviewInput): Promise<TestReviewResult> {
      const chat = makeChat(model, apiKey, true);
      const system = [
        "你是测试审查器。只输出一个 JSON 对象，不要解释，不要 Markdown。",
        'JSON 结构：{"issues":["..."],"missingCoverage":["..."]}；没有就输出空数组。',
        "issues 只报行为/场景层面的过度约束：",
        "1) 测试断言了任务没要求的额外操作、实体或状态（例如任务只要 A→B，测试还要求切换对象、并发、性能）；",
        "2) 测试只断言现状而不是新行为；",
        "3) 测试与任务描述矛盾。",
        "missingCoverage 只报任务明确要求、但新增测试没有覆盖的行为（例如“重复导入不重复记账”没有对应断言）。",
        "不要报状态码、字段名、HTTP 方法、响应格式等实现惯例，除非任务明确要求；现有项目已经在用的约定不算过度约束。",
        "不确定就不要报；宁可漏报，不要误报。",
        "不要建议改生产代码；只列测试问题。",
      ].join("\n");
      return invokeStructured(
        chat,
        system,
        buildTestReviewPrompt(input),
        { parse: (value: unknown) => testReviewSchema.parse(value) },
        model.model ?? "unknown",
        input.budget === undefined ? undefined : () => assertBudget(input.budget),
      );
    },
  };
}

/** 工具循环里已经落过盘时，needMoreInfo 不应再终止本步；交给 harness 验收。 */export function toolLoopOutcome(
  appliedEdits: number,
  needMoreInfo?: string,
): { done: true; needMoreInfo?: string } {
  if (needMoreInfo !== undefined && needMoreInfo !== "" && appliedEdits === 0) {
    return { done: true, needMoreInfo };
  }
  return { done: true };
}

export function buildToolCoderPrompt(input: CoderInput, observation?: string): string {
  const parts = [
    `任务：${input.task}`,
    `步骤：${input.step.title}（${input.step.kind}）`,
    `意图：${input.step.intent}`,
    `授权文件（只能改这些）：${input.step.files.join(", ") || "（无）"}`,
    input.isContinuation === true
      ? "该文件在前面的步骤已经写过（可能是骨架/部分实现）：先读当前内容，直接补全或局部修改，不要重建整个文件。"
      : "",
    input.step.kind === "bootstrap"
      ? "bootstrap 步骤：先读同目录现有测试和输入 parser/schema，复用项目真实格式；只断言任务明确要求的行为，不要新增场景。"
      : "",
    input.constraints.length > 0 ? `约束：${input.constraints.join("；")}` : "",
    input.diagnosis !== undefined && input.diagnosis !== ""
      ? `失败定位（优先检查这些文件）：\n${truncate(input.diagnosis, 2000)}`
      : "",
    input.contracts !== undefined && input.contracts.length > 0
      ? `跨文件契约（保持同名/同签名，不要自行改名）：\n${input.contracts
          .slice(0, 30)
          .map((contract) => `- ${contract.name} [${contract.stepId}]：${contract.definition}`)
          .join("\n")}`
      : "",
    input.schemaIndex !== undefined && input.schemaIndex !== ""
      ? `Schema/DDL 索引（写 SQL 前先确认列与方言）：\n${truncate(input.schemaIndex, 5000)}`
      : "",
    input.dataIndex !== undefined && input.dataIndex !== ""
      ? `数据/工件画像（解析输入前先看结构，不要猜字段/选择器）：\n${truncate(input.dataIndex, 5000)}`
      : "",
    input.repoNotes !== undefined && input.repoNotes !== ""
      ? `已读文件笔记（不要重复读整文件；用 grep 定位，或直接 apply_edit；冲突会回传当前内容）：\n${truncate(input.repoNotes, 3000)}`
      : "",
    input.bootstrapTemplate !== undefined
      ? `同包已有集成测试模板（复用登录/Actor/清理；不要照抄断言）：\n文件：${input.bootstrapTemplate.path}\n${truncate(input.bootstrapTemplate.content, 6000)}`
      : "",
    input.previousFailure !== undefined
      ? `上一次失败：${input.previousFailure.code}${
          input.previousFailure.detail
            ? `\n失败用例：\n${formatFailures(input.previousFailure.detail.failures)}\n失败输出：\n${truncate(input.previousFailure.detail.output ?? "", 1500)}`
            : ""
        }${input.previousFailure.diff ? `\n上一次 diff：\n${truncate(input.previousFailure.diff, 3000)}` : ""}`
      : "",
    `仓库文件（最多 50 条）：\n${(input.repoFiles ?? []).slice(0, 50).join("\n") || "（无）"}`,
    "可用工具：read_file / list_files / grep / find_symbol / apply_edit / run_check / authorize。",
    "先用工具读、查、确认签名与 schema，再 apply_edit 修改，再 run_check 看真实测试结果；失败就继续改。",
    "同一文件不要重复读；每轮最多读 8 个不同文件，read_file 会提示已缓存，优先用 grep/find_symbol 精确定位。",
    "同一 pattern 不要重复 grep；无匹配就换关键词或直接编辑，不要机械重试。",
    "现有测试全绿只证明没回归；新增/修改行为必须让覆盖该行为的测试变绿，不能只跑旧测试就宣布完成。",
    "失败可能发生在前面步骤已提交的文件（repository/service/model）；需要时用 authorize 申请修改它，不要只在当前 step 的文件里绕。",
    "失败测试、代码定位、需要改前一步文件，都用 read_file/grep/authorize 继续解决；不要用 needMoreInfo 表示代码或测试问题，它只用于业务规则/产品契约缺失。",
    "失败是 500/异常时，先按 traceback 的文件路径和异常类型定位，改那个文件；async SQLAlchemy 用 select/execute，不要用 session.query()。",
    "字段可能是加密存储（随机 IV）：不要用重新加密后的值做等值比较/去重；去重优先用稳定字段（id/外键/日期/金额/type/source），或先读 repository 的 create/_encrypt 确认库里的实际形态。",
    "单次 newText 不超过 6000 字符；本次 run 新建的大文件可用 append 分段，已存在文件必须用 replace（oldText 精确匹配）或 create 新文件，不要对已存在文件用 append。",
    "新建文件必须用 op=create；replace 只能用于已存在文件，oldText 必须非空且精确匹配；不确定时用 create/append，不要输出空 oldText 的 replace。",
    "step.files 里的文件已经授权；bootstrap 目标测试直接用 apply_edit create，不需要 authorize。authorize 只用于 step.files 之外、inventory 内的非测试文件。",
    "新增外键时，考虑 ON DELETE CASCADE 或现有测试的 cleanup 顺序，避免测试清理时外键约束失败。",
    "不要修改未授权文件或测试文件。",
    '完成时只输出 JSON：{"done":true}；只有业务规则/产品契约缺失才输出 {"needMoreInfo":"..."}。',
    '已经 apply_edit 后如果认为完成，直接输出 {"done":true}；不要用 needMoreInfo 表示“本步无需改动”。',
  ];
  const base = parts.filter((part) => part !== "").join("\n\n");
  return observation === undefined
    ? base
    : `${base}\n\n上一轮目标检查失败，输出如下（只修这个问题）：\n${truncate(observation, 2000)}`;
}

export function repeatedReadNotice(path: string, lines: number, count: number): string {
  return `（已读第 ${count} 次：${path}，${lines} 行。不要重复读整文件；用 grep 定位，或直接 apply_edit；冲突会回传当前内容。）`;
}

function createCoder(model: ModelConfig, apiKey: string | undefined): Coder {
  const run = async (input: CoderInput, observation?: string): Promise<CodeResult> => {
      assertBudget(input.budget);
      const readPhase = await runReadPhase(model, apiKey, input);
      assertBudget(input.budget);
      const chat = makeChat(model, apiKey, true);
      const system = [
        "你是编码器。只输出一个 JSON 对象，不要解释，不要 Markdown。",
        `JSON 结构：{"edits":[{"path":"相对路径","op":"replace|create|delete","oldText":"...","newText":"...","reason":"..."}],"needMoreInfo":"可选"}`,
        "replace 的 oldText 必须与目标文件当前内容逐字符唯一匹配；不要改测试文件；只改授权文件。",
        "bootstrap 步骤只能 create 新测试文件；feature/verify 阶段的测试文件只读，不要尝试 replace 它们。",
        "bootstrap 测试必须断言当前尚未实现的行为，并且必须在现有代码上失败（红）；只断言现状的测试会被判 INVALID_TEST。",
        "bootstrap 测试优先走任务描述里的公共入口（HTTP API / CLI / 公共函数）；只有任务本身就是内部模块时才直接调 service/repository。写测试前先读实现里的 parser/schema/现有测试，复用项目真实输入格式，不要自创列名、字段或额外场景。必须写 SQL 时先读 db/migration 和 src/test/resources，只使用已有列和项目 SQL 方言，不要发明列名/函数。",
        "bootstrap 测试只覆盖任务要求的新行为，不要顺手锁定无关聚合/内部细节；测试应能在现有代码上因目标行为失败。",
        "bootstrap 测试必须使用唯一用户名/邮箱/ID，不要复用现有测试的固定账号，避免全量验收时 UNIQUE 冲突。",
        "新增/修改行为时，现有测试全绿不算完成；必须让覆盖新行为的测试变绿，不能只跑旧测试就宣布完成。",
        "字段可能是加密存储（随机 IV）：不要用重新加密后的值做等值比较/去重；去重优先用稳定字段（id/外键/日期/金额/type/source），或先读 repository 的 create/_encrypt 确认库里的实际形态。",
        "新增外键时，考虑 ON DELETE CASCADE 或现有测试的 cleanup 顺序，避免测试清理时外键约束失败。",
        "文件未授权只能用 {\"authorize\":[\"路径\"]}（repo map 内、≤3、非测试文件）；禁止用 needMoreInfo 表达授权问题。",
        "API/方法签名/表结构/测试脚手架可以用 find_symbol/read_file/grep 查到，不要用 needMoreInfo 表达；needMoreInfo 只用于业务规则/产品契约缺失。",
        "单次 newText 不超过 6000 字符；本次 run 新建的大文件可用 append 分段，已存在文件必须用 replace（oldText 精确匹配）或 create 新文件，不要对已存在文件用 append。",
        "新建文件必须用 op=create；replace 只能用于已存在文件，oldText 必须非空且精确匹配；不确定时用 create/append，不要输出空 oldText 的 replace。",
      ].join("\n");
      const user = await buildCoderPrompt(input, readPhase);
      const withObservation = observation === undefined
        ? user
        : `${user}\n\n上一轮目标检查失败，输出如下（只修这个问题，不要重写已正确部分）：\n${truncate(observation, 2000)}`;
      return invokeCodeResult(
        chat,
        system,
        withObservation,
        model.model ?? "unknown",
        () => assertBudget(input.budget),
      );
  };
  const legacyTurn = async (
    input: CoderInput,
    observation?: string,
  ): Promise<Awaited<ReturnType<CoderSession["next"]>>> => {
    const result = await run(input, observation);
    return {
      edits: result.edits,
      done: true,
      ...(result.needMoreInfo === undefined ? {} : { needMoreInfo: result.needMoreInfo }),
      ...(result.authorize === undefined || result.authorize.length === 0
        ? {}
        : { authorize: { paths: result.authorize, reason: "coder requested" } }),
    };
  };

  const runWithTools = async (
    input: CoderInput,
    observation: string | undefined,
    readCache: Map<string, string>,
  ): Promise<Awaited<ReturnType<CoderSession["next"]>>> => {
    const coderTools = input.coderTools;
    const fallback = async (): Promise<Awaited<ReturnType<CoderSession["next"]>>> => {
      readCache.clear();
      return legacyTurn(input, observation);
    };
    if (coderTools === undefined) return fallback();
    assertBudget(input.budget);

    // 工具历史会整段回传，调用越多成本近似平方增长；28 足够覆盖探索+修改。
    const MAX_TOOL_CALLS = 28;
    const MAX_READ_ONLY = 12;
    const readBudget = new ReadBudget(8);
    const readCounts = input.readCounts ?? new Map<string, number>();
    let appliedEdits = 0;
    const failedEdits = new Set<string>();
    let toolCalls = 0;
    let readOnlyCalls = 0;
    let budgetExhausted = false;
    const guard = async <T>(
      name: string,
      target: string,
      fn: () => Promise<T>,
    ): Promise<T | string> => {
      // run 预算优先于工具预算：超限直接抛出，不再多调一次模型。
      assertBudget(input.budget);
      if (budgetExhausted || toolCalls >= MAX_TOOL_CALLS) {
        if (!budgetExhausted) {
          budgetExhausted = true;
          await coderTools.trace?.("budget_exhausted", { limit: MAX_TOOL_CALLS });
        }
        return `工具预算耗尽（${MAX_TOOL_CALLS}）；不要再调用工具，直接输出 done 或 needMoreInfo`;
      }
      toolCalls += 1;
      try {
        const result = await fn();
        await coderTools.trace?.(name, { target, ok: true, index: toolCalls });
        return result;
      } catch (error) {
        await coderTools.trace?.(name, {
          target,
          ok: false,
          index: toolCalls,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    };
    // 只读调查要有硬上限：否则模型会把整个工具预算花在反复 grep/read 上。
    const readOnly = async <T>(
      name: string,
      target: string,
      fn: () => Promise<T>,
    ): Promise<T | string> => {
      if (readOnlyCalls >= MAX_READ_ONLY) {
        return `只读工具预算耗尽（${MAX_READ_ONLY}）；不要再读/查，直接 apply_edit 或输出 done`;
      }
      readOnlyCalls += 1;
      return guard(name, target, fn);
    };

    const readFile = tool(
      async (args: { path: string; offset?: number; limit?: number }) => {
        if (!readCache.has(args.path) && !readBudget.allow(args.path)) {
          return "读取预算用尽（本轮最多 8 个不同文件）；请直接 apply_edit/run_check，或只重读已读文件。";
        }
        return readOnly("read_file", args.path, async () => {
          const cached = readCache.has(args.path);
          const previous = readCounts.get(args.path) ?? 0;
          let content = readCache.get(args.path);
          if (content === undefined) {
            const result = await readFileTool({
              repoRoot: input.repoPath,
              path: args.path,
              numbered: false,
            });
            content = result.content;
            readCache.set(args.path, content);
          }
          const lines = content.split("\n");
          readCounts.set(args.path, previous + 1);
          // 第二次整文件读取只回笔记，不再回传全文；精确定位用 grep 或 offset/limit。
          if (cached && previous >= 1 && args.offset === undefined && args.limit === undefined) {
            return repeatedReadNotice(args.path, Math.max(0, lines.length - 1), previous + 1);
          }
          const offset = Math.max(1, args.offset ?? 1);
          const limit = Math.max(1, Math.min(args.limit ?? 200, 400));
          const slice = lines.slice(offset - 1, offset - 1 + limit);
          const numbered = slice
            .map((line, index) => `${String(offset + index).padStart(4, " ")}| ${line}`)
            .join("\n");
          return `${
            cached ? "（已缓存；不要重复读同一文件）\n" : ""
          }${truncate(numbered, 6000)}`;
        });
      },
      {
        name: "read_file",
        description: "读取仓库内一个文件（默认前 200 行、最多 6000 字符）；支持 offset/limit",
        schema: {
          type: "object",
          properties: {
            path: { type: "string" },
            offset: { type: "number" },
            limit: { type: "number" },
          },
          required: ["path"],
        },
      },
    );

    const listFiles = tool(async () => readOnly("list_files", "*", async () => {
      const result = await listFilesTool({ repoRoot: input.repoPath });
      return truncate(result.files.slice(0, 500).join("\n"), 6000);
    }), {
      name: "list_files",
      description: "列出仓库内文件（相对路径）",
      schema: { type: "object", properties: {} },
    });

    const grepSeen = new Map<string, string>();
    const grep = tool(
      async (args: { pattern: string }) => readOnly("grep", args.pattern, async () => {
        const cached = grepSeen.get(args.pattern);
        if (cached !== undefined) {
          return `（同一 pattern 已查过，结果相同；不要重复查询，直接根据结果编辑）\n${cached}`;
        }
        const result = await grepTool({ repoRoot: input.repoPath, pattern: args.pattern, maxMatches: 50 });
        const joined = result.matches
          .map((match) => `${match.path}:${match.line}: ${match.text}`)
          .join("\n");
        const text = joined === "" ? `（无匹配：${args.pattern}；换关键词或用 read_file）` : truncate(joined, 6000);
        grepSeen.set(args.pattern, text);
        return text;
      }),
      {
        name: "grep",
        description: "按正则搜索仓库内容，返回 路径:行号: 内容",
        schema: {
          type: "object",
          properties: { pattern: { type: "string" } },
          required: ["pattern"],
        },
      },
    );

    const findSymbol = tool(
      async (args: { query: string }) => readOnly("find_symbol", args.query, async () => {
        const matches = await findSymbols(input.repoPath, input.repoFiles ?? [], args.query, 30);
        return truncate(
          matches.length === 0
            ? "（没有匹配的签名）"
            : matches.map((match) => `${match.path}: ${match.signature}`).join("\n"),
          6000,
        );
      }),
      {
        name: "find_symbol",
        description: "按类名/方法名查签名；传类名返回该类的全部方法",
        schema: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
      },
    );

    const applyEdit = tool(
      async (args: {
        path: string;
        op: "replace" | "create" | "delete" | "append";
        oldText?: string;
        newText?: string;
        reason: string;
      }) => guard("apply_edit", args.path, async () => {
        const key = `${args.path}|${args.op}|${args.oldText ?? ""}|${args.newText?.length ?? 0}|${(args.newText ?? "").slice(0, 120)}`;
        if (failedEdits.has(key)) {
          return "（同一 edit 已失败过，不要原样重试；改用 replace/create 或调整内容）";
        }
        try {
          await coderTools.applyEdit({
            path: args.path,
            op: args.op,
            ...(args.oldText === undefined ? {} : { oldText: args.oldText }),
            ...(args.newText === undefined ? {} : { newText: args.newText }),
            reason: args.reason,
          });
          appliedEdits += 1;
          readCache.delete(args.path);
          return `applied: ${args.op} ${args.path}`;
        } catch (error) {
          const code = (error as { code?: string }).code ?? "ERROR";
          failedEdits.add(key);
          const base = `${code}: ${error instanceof Error ? error.message : String(error)}`;
          if (code !== "PATCH_CONFLICT") return base;
          // oldText 不匹配时直接把当前内容交回去；只读预算耗尽后也能修。
          try {
            const current = await readFileTool({
              repoRoot: input.repoPath,
              path: args.path,
              numbered: false,
            });
            const lines = current.content.split("\n").filter((line) => line.trim() !== "");
            const tail = lines.at(-1) ?? "";
            const suggestion =
              args.op === "append"
                ? `\n提示：append 只允许本次 run 新建文件。请改用 op=replace，oldText 取末尾一行（例如 ${JSON.stringify(truncate(tail, 160))}），newText = 该行 + 你要追加的内容。`
                : "";
            return `${base}${suggestion}\n当前文件内容（按此修正 oldText；已截断）：\n${truncate(current.content, 5000)}`;
          } catch {
            return base;
          }
        }
      }),
      {
        name: "apply_edit",
        description: "通过 harness 的 guard/tracking 应用一个 edit；返回 applied 或错误码",
        schema: {
          type: "object",
          properties: {
            path: { type: "string" },
            op: { type: "string", enum: ["replace", "create", "delete", "append"] },
            oldText: { type: "string" },
            newText: { type: "string" },
            reason: { type: "string" },
          },
          required: ["path", "op", "reason"],
        },
      },
    );

    const runCheck = tool(async () => guard("run_check", "", async () => {
      const check = await coderTools.runCheck();
      return `passed=${check.passed} exitCode=${check.exitCode}\n${truncate(check.output ?? "", 1500)}`;
    }), {
      name: "run_check",
      description: "运行当前步骤的目标检查/测试，返回 passed、exitCode 和输出摘要",
      schema: { type: "object", properties: {} },
    });

    const authorize = tool(
      async (args: { paths: string[] }) => guard("authorize", args.paths.join(","), async () => {
        const decision = await coderTools.authorize(args.paths);
        return `accepted=${decision.accepted.join(", ") || "-"} rejected=${decision.rejected.join(", ") || "-"}`;
      }),
      {
        name: "authorize",
        description: "申请扩大本步写权限（inventory 内、≤3、非测试文件）",
        schema: {
          type: "object",
          properties: { paths: { type: "array", items: { type: "string" } } },
          required: ["paths"],
        },
      },
    );

    try {
      const chat = makeChat(model, apiKey, false);
      const agent = createReactAgent({
        llm: chat,
        tools: [readFile, listFiles, grep, findSymbol, applyEdit, runCheck, authorize],
        messageModifier: (messages) => trimAgentHistory(messages, 14),
      });
      assertBudget(input.budget);
      const result = await withModelRetry(() =>
        agent.invoke(
          {
            messages: [
              new SystemMessage(
                "你是编码器。用工具读、查、改、跑目标测试；不要修改未授权文件或测试文件。最多 28 次工具调用；read_file 默认 200 行/6000 字符，优先 grep/find_symbol，避免重复读整文件或重复 grep。只读工具最多 12 次，之后必须 apply_edit。新建文件用 create；append 只能用于本次 run 新建的文件；已存在文件用 replace（oldText 非空且精确匹配）。bootstrap 测试优先走任务描述的公共入口，先读 parser/schema/现有测试复用真实输入格式；只断言任务明确行为。单次 newText ≤ 6000 字符。最后只输出 JSON：{\"done\":true} 或 {\"needMoreInfo\":\"...\"}。",
              ),
              new HumanMessage(buildToolCoderPrompt(input, observation)),
            ],
          },
          // 每次工具调用约消耗 2 个 superstep；recursionLimit 必须大于工具预算。
          { recursionLimit: 90 },
        ),
        { beforeAttempt: () => assertBudget(input.budget) },
      );
      const messages = (result as { messages?: unknown[] }).messages ?? [];
      for (const message of messages) {
        if ((message as { usage_metadata?: unknown }).usage_metadata !== undefined) {
          recordUsage(message, model.model ?? "unknown");
        }
      }
      const stop = input.budget?.();
      if (stop !== undefined && stop !== "") {
        if (appliedEdits > 0) return { edits: [], done: true };
        throw new BudgetExceededError(stop);
      }
      if (budgetExhausted) {
        // 预算耗尽不是业务 needMoreInfo：改过文件就交给 harness 验收，
        // 没改过就退回旧的结构化路径，避免整个 step 被机械性终止。
        if (appliedEdits > 0) return { edits: [], done: true };
        return fallback();
      }

      const text = textOf(messages.at(-1));
      try {
        const value = parseJson(text) as { needMoreInfo?: unknown };
        const needMoreInfo =
          typeof value.needMoreInfo === "string" && value.needMoreInfo !== ""
            ? value.needMoreInfo
            : undefined;
        return { edits: [], ...toolLoopOutcome(appliedEdits, needMoreInfo) };
      } catch {
        // edits 已经通过工具落盘；最终文字不是 JSON 时按完成处理。
      }
      if (appliedEdits === 0) return fallback();
      return { edits: [], done: true };
    } catch (error) {
      if (error instanceof BudgetExceededError) {
        if (appliedEdits > 0) return { edits: [], done: true };
        throw error;
      }
      // 工具循环失败：没改过文件就退回旧的结构化路径；改过则交给 harness 验收。
      if (appliedEdits === 0) return fallback();
      return { edits: [], done: true };
    }
  };

  return {
    code: (input) => run(input),
    session: (input) => {
      const fallbackCache = new Map<string, string>();
      return {
        next: async (nextInput, observation) => {
          if (nextInput.coderTools !== undefined) {
            return runWithTools(
              nextInput,
              observation,
              nextInput.readCache ?? fallbackCache,
            );
          }
          return legacyTurn(nextInput, observation);
        },
      };
    },
  };
}

interface ReadPhaseResult {
  summary: string;
  files: Array<{ path: string; content: string }>;
}

async function runReadPhase(
  model: ModelConfig,
  apiKey: string | undefined,
  input: CoderInput,
): Promise<ReadPhaseResult> {
  if (model.tools !== true) return { summary: "（未启用读工具）", files: [] };
  assertBudget(input.budget);

  const reads: string[] = [];
  const readsByTool = {
    read_file: async (path: string): Promise<string> => {
      if (reads.length >= 8) return "读取次数已达上限（8），请直接给代码";
      const result = await readFileTool({ repoRoot: input.repoPath, path, numbered: true });
      reads.push(path);
      return result.content;
    },
  };

  const MAX_READ_CALLS = 8;
  let toolCalls = 0;
  const guard = <T>(fn: () => Promise<T>): Promise<T | string> => {
    assertBudget(input.budget);
    if (toolCalls >= MAX_READ_CALLS) {
      return Promise.resolve(`工具调用次数已达上限（${MAX_READ_CALLS}），请直接给代码`);
    }
    toolCalls += 1;
    return fn();
  };

  const readFile = tool(
    async (args: { path: string }) => guard(() => readsByTool.read_file(args.path)),
    {
      name: "read_file",
      description: "读取仓库内一个文件（带行号，便于按行修改）",
      schema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  );

  const listFiles = tool(async () => guard(async () => {
    const result = await listFilesTool({ repoRoot: input.repoPath });
    return result.files.slice(0, 500).join("\n");
  }), {
    name: "list_files",
    description: "列出仓库内文件（相对路径）",
    schema: { type: "object", properties: {} },
  });

  const grep = tool(
    async (args: { pattern: string }) => guard(async () => {
      const result = await grepTool({ repoRoot: input.repoPath, pattern: args.pattern, maxMatches: 50 });
      return result.matches.map((match) => `${match.path}:${match.line}: ${match.text}`).join("\n");
    }),
    {
      name: "grep",
      description: "按正则搜索仓库内容，返回 路径:行号: 内容",
      schema: {
        type: "object",
        properties: { pattern: { type: "string" } },
        required: ["pattern"],
      },
    },
  );

  const findSymbol = tool(
    async (args: { query: string }) => guard(async () => {
      const matches = await findSymbols(input.repoPath, input.repoFiles ?? [], args.query, 30);
      return matches.length === 0
        ? "（没有匹配的签名）"
        : matches.map((match) => `${match.path}: ${match.signature}`).join("\n");
    }),
    {
      name: "find_symbol",
      description: "按类名/方法名查签名（参数、返回类型）；写代码前先确认 API，不要猜参数",
      schema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    },
  );

  const chat = makeChat(model, apiKey, false);
  const agent = createReactAgent({ llm: chat, tools: [readFile, listFiles, grep, findSymbol] });
  let messages: unknown[] = [];
  try {
    const result = await withModelRetry(() =>
      agent.invoke(
        {
          messages: [
            new SystemMessage(
              `你可以用只读工具查看仓库。最多 ${MAX_READ_CALLS} 次工具调用；不要修改任何文件。写代码前先用 find_symbol 确认相关方法/构造器签名。`,
            ),
            new HumanMessage(buildReadPrompt(input)),
          ],
        },
        // 每次工具调用约 2 个 superstep；调查阶段失败不能拖死整个 coder。
        { recursionLimit: MAX_READ_CALLS * 2 + 10 },
      ),
      { beforeAttempt: () => assertBudget(input.budget) },
    );
    messages = (result as { messages?: unknown[] }).messages ?? [];
  } catch (error) {
    if (error instanceof BudgetExceededError) throw error;
    // 只读调查是可选增强：失败就跳过，阶段 2 仍然可以基于 inventory/工具循环编码。
  }
  for (const message of messages) {
    if ((message as { usage_metadata?: unknown }).usage_metadata !== undefined) {
      recordUsage(message, model.model ?? "unknown");
    }
  }
  assertBudget(input.budget);
  const last = messages.at(-1);
  const summary = textOf(last).slice(0, 4000);

  const files: Array<{ path: string; content: string }> = [];
  for (const path of [...new Set(reads)]) {
    try {
      const content = await readFileTool({ repoRoot: input.repoPath, path });
      files.push({ path, content: content.content });
    } catch {
      // 读失败不影响阶段 2：要么模型换文件，要么返回 needMoreInfo
    }
  }
  return { summary: summary === "" ? "（无文本输出）" : summary, files };
}

function buildReadPrompt(input: CoderInput): string {
  return [
    `任务：${input.task}`,
    `当前步骤（${input.step.kind}）：${input.step.title}`,
    `意图：${input.step.intent}`,
    `授权文件：${input.step.files.join(", ") || "（无）"}`,
    `仓库文件（最多列 300 条）：\n${(input.repoFiles ?? []).slice(0, 300).join("\n") || "（无）"}`,
    `schema/测试配置：${
      (input.repoFiles ?? [])
        .filter((file) => /(?:db\/migration|schema[^/]*\.sql|application-test\.ya?ml)$/iu.test(file))
        .slice(0, 20)
        .join(", ") || "（无）"
    }`,
    input.dataIndex !== undefined && input.dataIndex !== ""
      ? `工件画像：\n${truncate(input.dataIndex, 4000)}`
      : "",
    input.previousFailure
      ? `上一次失败（${input.previousFailure.code}）：\n${input.previousFailure.diff ?? ""}`
      : "",
    "先读相关文件，确认要改的位置与当前内容。",
    "先确认要调用的方法/构造器签名（find_symbol），不要凭记忆猜参数。",
    "API/schema 不确定时先 find_symbol/read_file/grep；这些能查到，不要用 needMoreInfo。",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/** 模型常给非 generate 步骤塞空的 command/outputs；清掉再校验。 */
export function sanitizePlan(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  const plan = value as { steps?: unknown };
  if (!Array.isArray(plan.steps)) return value;
  for (const step of plan.steps) {
    if (step === null || typeof step !== "object") continue;
    const record = step as Record<string, unknown>;
    if (Array.isArray(record.command) && record.command.length === 0) delete record.command;
    if (Array.isArray(record.outputs) && record.outputs.length === 0) delete record.outputs;
    if (record.kind !== "generate") {
      delete record.command;
      delete record.outputs;
      delete record.network;
      delete record.timeoutMs;
    }
  }
  return value;
}

export function formatFailures(
  failures: ReadonlyArray<{ test: string; message: string }>,
): string {
  if (failures.length === 0) return "（未解析出用例）";
  return failures
    .map((failure) => `- ${failure.test}${failure.message ? `：${failure.message}` : ""}`)
    .join("\n");
}

/** planner 的 Repo Intelligence：签名 + 调用方 + 测试脚手架。 */
export function renderRepoIntelligence(inventory: PlannerInput["inventory"]): string {
  const lines: string[] = [];

  // DDL 放最前：写测试/SQL 时列名和方言是硬约束，不能被签名段落挤掉。
  const schemaIndex = renderSchemaIndex(inventory.schemas, 6000);
  if (schemaIndex !== "") {
    lines.push("Schema/DDL 索引（写 SQL/断言前先确认列与方言）：", schemaIndex);
  }

  const production = inventory.files
    .filter((file) => !isTestFile(file.path) && file.signatures.length > 0)
    .slice(0, 30);
  const tests = inventory.files
    .filter((file) => isTestFile(file.path) && file.testPatterns.length > 0)
    .slice(0, 5);

  if (production.length > 0) {
    lines.push("关键签名（参数/返回类型，写代码前先确认）：");
    for (const file of production) {
      const callers = file.references.slice(0, 3).join(", ");
      const signatures = file.signatures.slice(0, 3).join(" ; ");
      lines.push(`- ${file.path}${callers ? ` (callers: ${callers})` : ""}: ${signatures}`);
    }
  }
  if (tests.length > 0) {
    lines.push("测试脚手架（登录/Actor/清理）：");
    for (const file of tests) {
      lines.push(`- ${file.path}: ${file.testPatterns.slice(0, 3).join(" ; ")}`);
    }
  }
  return truncate(lines.join("\n"), 12000);
}

function renderFileList(inventory: PlannerInput["inventory"]): string {
  const lines = inventory.files.slice(0, 200).map((file) => {
    const symbols = file.symbols.slice(0, 8).join(", ");
    const refs = file.references.slice(0, 5).join(", ");
    return symbols === ""
      ? `${file.path} | ${file.lines === 0 ? "?" : file.lines} | -${refs ? ` | refs: ${refs}` : ""}`
      : `${file.path} | ${file.lines} | ${symbols}${refs ? ` | refs: ${refs}` : ""}`;
  });
  return truncate(lines.join("\n"), 16000);
}

export function buildPlannerPrompt(input: PlannerInput, investigation = ""): string {
  const intelligence = renderRepoIntelligence(input.inventory);
  const artifacts = renderArtifactIndex(input.inventory.artifacts ?? []);
  return [
    `任务：${input.task}`,
    "",
    "inventory（唯一事实来源，不要假设仓库里有这里没写的东西）：",
    `- 文件数：${input.inventory.totals.files}，测试文件数：${input.inventory.testFileCount}，有测试：${input.inventory.hasTests}`,
    `- verify 候选：${input.inventory.verifyCandidates.join(" | ") || "（无）"}`,
    `- 测试文件：${input.inventory.testFiles.slice(0, 50).join(", ") || "（无）"}`,
    `- 文件清单（路径 | 行数 | 顶层符号）：\n${renderFileList(input.inventory)}`,
    ...(intelligence === "" ? [] : [`- Repo Intelligence：\n${intelligence}`]),
    ...(artifacts === "" ? [] : [`- 数据/工件画像：\n${artifacts}`]),
    ...(investigation === ""
      ? []
      : [`- 调查笔记（模型自己读仓库得到，优先于猜测）：\n${truncate(investigation, 5000)}`]),
    `- 构建配置：${input.inventory.buildConfigs.map((config) => config.path).join(", ") || "（无）"}`,
    ...(input.failure !== undefined
      ? [`- 上一轮失败：${input.failure.code}${input.failure.summary ? `（${input.failure.summary}）` : ""}`, input.failure.diff ? `- 失败时的 diff：\n${truncate(input.failure.diff, 3000)}` : ""]
      : []),
    ...(input.failure?.code === "SCRIPT_FAILED"
      ? ["- generate 失败时先看失败详情：把脚本实际写出的每个文件都补进该步 outputs，或让脚本只写 outputs 内的路径；outputs 必须是文件路径（不能是目录），不能包含测试文件。"]
      : []),
    ...(input.failure?.code === "OUTPUT_TOO_LARGE"
      ? ["- 上一轮单次 edits 过大：把脚本/文件拆成更多小步，或明确要求用 append 分段写；不要一步重写整个大文件。"]
      : []),
    ...(input.compaction === true
      ? ["- 上一版计划超过步数上限，请合并步骤、压缩到上限内再输出。"]
      : []),
    ...(input.completed !== undefined && input.completed.length > 0
      ? [`- 已完成步骤（冻结）：\n${input.completed.map((line) => `  - ${line}`).join("\n")}`, "- 重规划只能重排失败步及之后，不得重排已完成步骤或 bootstrap。"]
      : []),
    ...input.inventory.buildConfigs
      .filter((config) => config.path === "package.json")
      .map((config) => `- package.json 关键段：\n${truncate(config.excerpt, 1500)}`),
  ].join("\n");
}

async function buildCoderPrompt(input: CoderInput, readPhase: ReadPhaseResult): Promise<string> {
  const parts = [
    `任务：${input.task}`,
    `步骤：${input.step.title}（${input.step.kind}）`,
    `意图：${input.step.intent}`,
    `授权文件（只能改这些）：${input.step.files.join(", ") || "（无）"}`,
  ];

  if (input.constraints.length > 0) {
    parts.push(`约束：${input.constraints.join("；")}`);
  }
  if (input.diagnosis !== undefined && input.diagnosis !== "") {
    parts.push(`失败定位（优先检查这些文件）：\n${truncate(input.diagnosis, 2000)}`);
  }
  if (input.contracts !== undefined && input.contracts.length > 0) {
    parts.push(
      `跨文件契约（保持同名/同签名，不要自行改名）：\n${input.contracts
        .slice(0, 30)
        .map((contract) => `- ${contract.name} [${contract.stepId}]：${contract.definition}`)
        .join("\n")}`,
    );
  }
  if (input.previousFailure) {
    parts.push(`上一次失败：${input.previousFailure.code}`);
    if (input.previousFailure.diff) {
      parts.push(`上一次 diff：\n${input.previousFailure.diff.slice(0, 4000)}`);
    }
    if (input.previousFailure.detail) {
      parts.push(`失败用例（含断言消息）：\n${formatFailures(input.previousFailure.detail.failures)}`);
      if (input.previousFailure.detail.output) {
        parts.push(`失败输出（截断）：\n${truncate(input.previousFailure.detail.output, 1500)}`);
      }
    }
  }

  if (input.schemaIndex !== undefined && input.schemaIndex !== "") {
    parts.push(
      `Schema/DDL 索引（写 SQL/断言前先确认列与方言；不要发明列名）：\n${truncate(input.schemaIndex, 5000)}`,
    );
  }
  if (input.dataIndex !== undefined && input.dataIndex !== "") {
    parts.push(
      `数据/工件画像（解析输入前先看结构；不要猜字段/选择器）：\n${truncate(input.dataIndex, 5000)}`,
    );
  }
  if (input.repoNotes !== undefined && input.repoNotes !== "") {
    parts.push(
      `已读文件笔记（不要重复读整文件；用 grep 定位，或直接 apply_edit）：\n${truncate(input.repoNotes, 3000)}`,
    );
  }

  if (input.bootstrapTemplate !== undefined) {
    parts.push(
      `同包已有集成测试模板（复用登录/Actor/清理；只参考结构，不要照抄断言）：\n` +
        `文件：${input.bootstrapTemplate.path}\n` +
        truncate(input.bootstrapTemplate.content, 6000),
    );
  }

  for (const file of readPhase.files.slice(0, 3)) {
    if (input.isContinuation === true) {
      const lines = file.content.split("\n").filter((line) => line !== "");
      const tail = lines.slice(-20);
      parts.push(
        `文件 ${file.path} 已存在（共 ${lines.length} 行）。这是续写步骤：用 op=append 追加到文件末尾，不要重复已有部分。下面是文件最后 20 行，必须保证追加后能接上：\n${tail.map((line, index) => `${lines.length - tail.length + index + 1}| ${line}`).join("\n")}`,
      );
    } else {
      parts.push(`文件 ${file.path} 当前内容：\n${truncate(file.content, 6000)}`);
    }
  }
  parts.push(`阶段 1 的观察：\n${truncate(readPhase.summary, 3000)}`);
  return parts.join("\n\n");
}

async function invokeCodeResult(
  chat: ChatOpenAI,
  system: string,
  user: string,
  modelName: string,
  beforeCall?: () => void,
): Promise<CodeResult> {
  let lastError = "";
  for (let attempt = 0; attempt <= MAX_STRUCTURED_RETRIES; attempt += 1) {
    beforeCall?.();
    const prompt =
      attempt === 0
        ? user
        : `${user}\n\n上一次输出有问题：${lastError}\n请重新输出代码围栏。新建文件用 create；replace 的 oldText 不能为空且必须精确匹配。`;
    const response = await withModelRetry(
      () => chat.invoke([new SystemMessage(system), new HumanMessage(prompt)]),
      beforeCall === undefined ? {} : { beforeAttempt: beforeCall },
    );
    recordUsage(response, modelName);
    const text = textOf(response);
    try {
      const { blocks, errors } = parseCodeBlocks(text);
      if (errors.length > 0) throw new Error(errors.join("；"));
      if (blocks.length === 0) {
        return codeResultSchema.parse(parseJson(text));
      }
      return codeResultSchema.parse({
        edits: blocks.map((block) => ({
          path: block.path,
          op: block.op,
          ...(block.op === "replace"
            ? { lineStart: block.lineStart, lineEnd: block.lineEnd }
            : {}),
          newText: block.content,
          reason: "code block",
        })),
      });
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  throw new Error(`代码输出连续 ${MAX_STRUCTURED_RETRIES + 1} 次不合法：${lastError}`);
}

async function invokeStructured<T>(
  chat: ChatOpenAI,
  system: string,
  user: string,
  schema: { parse: (value: unknown) => T },
  modelName: string,
  beforeCall?: () => void,
): Promise<T> {
  let lastError = "";
  let lastText = "";
  for (let attempt = 0; attempt <= MAX_STRUCTURED_RETRIES; attempt += 1) {
    beforeCall?.();
    const prompt =
      attempt === 0
        ? user
        : `${user}\n\n上一次输出不合 schema：${lastError}\n请重新输出完整 JSON。`;
    const response = await withModelRetry(
      () => chat.invoke([new SystemMessage(system), new HumanMessage(prompt)]),
      beforeCall === undefined ? {} : { beforeAttempt: beforeCall },
    );
    recordUsage(response, modelName);
    lastText = textOf(response);
    try {
      return schema.parse(parseJson(lastText));
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  throw new Error(`结构化输出连续 ${MAX_STRUCTURED_RETRIES + 1} 次不合法：${lastError}\n输出片段：${lastText.slice(0, 400)}`);
}

/** 模型偶尔包 ```json 围栏；只接受单个 JSON 对象。 */
export function parseJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)```$/m.exec(trimmed);
  const body = fenced?.[1]?.trim() ?? trimmed;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(`输出里找不到 JSON 对象：${body.slice(0, 200)}`);
  }
  return JSON.parse(body.slice(start, end + 1)) as unknown;
}

function makeChat(model: ModelConfig, apiKey: string | undefined, jsonMode: boolean): ChatOpenAI {
  const modelKwargs: Record<string, unknown> = {};
  if (model.thinking !== undefined) {
    modelKwargs.thinking = { type: model.thinking ? "enabled" : "disabled" };
  }
  if (model.reasoningEffort !== undefined) {
    modelKwargs.reasoning_effort = model.reasoningEffort;
  }
  if (jsonMode) {
    modelKwargs.response_format = { type: "json_object" };
  }
  return new ChatOpenAI({
    model: model.model ?? "deepseek-flash",
    apiKey: apiKey ?? "missing-key",
    temperature: model.temperature,
    configuration: model.baseURL === undefined ? undefined : { baseURL: model.baseURL },
    modelKwargs,
  });
}

function requireModel(config: Config, role: "planner" | "coder"): ModelConfig {
  const model = config.models[role];
  if (model.model === null) {
    throw new Error(`${role} 没有配置模型（model: null）`);
  }
  return model;
}

export function textOf(message: unknown): string {
  if (message === null || message === undefined) return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "string") return block;
        if (typeof block === "object" && block !== null && "text" in block) {
          return String((block as { text?: unknown }).text ?? "");
        }
        return "";
      })
      .join("");
  }
  return content === undefined ? "" : String(content);
}

/**
 * 工具循环的对话会指数级变贵：每次调用都回传完整历史。
 * 保留 system + 初始任务 + 最近若干条；裁剪点向前对齐到非 tool 消息，
 * 避免 OpenAI 因孤立的 tool 结果报错。
 */
export function trimAgentHistory<T extends { getType?: () => string }>(
  messages: readonly T[],
  max = 14,
): T[] {
  if (messages.length <= max) return [...messages];
  const typeOf = (message: T): string =>
    typeof message.getType === "function" ? message.getType() : "";
  const system = messages.filter((message) => typeOf(message) === "system");
  const firstHuman = messages.find((message) => typeOf(message) === "human");
  let start = messages.length - max;
  while (start > 0 && typeOf(messages[start] as T) === "tool") start -= 1;
  const head = [...system, ...(firstHuman === undefined ? [] : [firstHuman])];
  const tail = messages.slice(start).filter((message) => !head.includes(message));
  return [...head, ...tail];
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…（已截断）`;
}

/** planner 选中的文件太多时只给前 5 个，避免上下文爆炸（§1.2）。 */
export function allowedStepFiles(step: PlanStep): string[] {
  return step.files.slice(0, 3);
}
