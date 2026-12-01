/**
 * LangGraph 运行时（docs/02-design.md §3.2、§8）
 *
 * 六个转移写成图：plan → code → test，失败按错误码回到 code / plan / failed。
 * 节点闭包持有 run 上下文（日志、工作副本、角色），图状态只放可序列化的 RunState。
 */
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { cp, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { Config } from "../config.ts";
import { openRunLog } from "../log/events.ts";
import type { EventType } from "../log/events.ts";
import type { Edit, FailureCode, PlanStep, VerifyResult, WarningCode } from "../protocol/schema.ts";
import { classifyVerifyFailure, decideAfterTest } from "./decide.ts";
import { auditPlan } from "./plan-audit.ts";
import {
  assertResumable,
  emptyUsage,
  readCheckpoint,
  writeCheckpoint,
  type Checkpoint,
} from "./checkpoint.ts";
import {
  bumpAttempt,
  bumpReplan,
  initialRunState,
  restartWithPlan,
  startStep,
  type Failure,
  type RunState,
} from "../state/state.ts";
import type { Coder, CoderTools, Debugger, Planner, Reviewer, Tester } from "../roles/types.ts";
import { ToolError, writeFileTool, type CreatedFiles } from "../tools/fs.ts";
import { normalizeRelative } from "../tools/guard.ts";
import { runScript } from "../tools/script.ts";
import { resetUsage, mergeUsage, usageSnapshot, type UsageSnapshot } from "../roles/usage.ts";
import { BudgetExceededError, budgetReason, budgetSoftReason } from "../roles/budget.ts";
import { costCNY, usageCostCNY } from "../roles/pricing.ts";
import { approveAuthorize } from "./authorize.ts";
import {
  diffSnapshots,
  hashTestFiles,
  isTestFile,
  verifyH0,
  verifyH1,
  type HashSnapshot,
} from "../tools/guard.ts";
import {
  commitAll,
  diffSince,
  prepareWorkspace,
  resetHard,
  resumeWorkspace,
  type Workspace,
  type WorkspaceMode,
} from "./workspace.ts";
import { addedTestObserved, inventoryOf, runRedCheck } from "./run-helpers.ts";
import { formatCheckObservation, looksLikeSetupFailure } from "./test-quality.ts";
import { renderArtifactIndex } from "../context/artifacts.ts";
import { rankInventoryFromRepo } from "../context/relevance.ts";
import { renderSchemaIndex } from "../context/schema.ts";
import { findBootstrapTemplate } from "../context/template.ts";
import { validatePlanFiles, validateStepFiles } from "./plan-guard.ts";

export interface RunTaskInput {
  task: string;
  repoPath: string;
  /** eval 一律 isolated（§3.4）。 */
  mode: WorkspaceMode;
  config: Config;
  runsDir?: string;
  planner: Planner;
  coder: Coder;
  tester: Tester;
  /** 失败定位器；不提供则跳过诊断。 */
  debugger?: Debugger;
  /** 测试审查器；不提供则跳过审查。 */
  reviewer?: Reviewer;
  now?: () => Date;
  onEvent?: (event: import("../log/events.ts").Event) => void;
  warnings?: readonly WarningCode[];
  /** eval setup 输入：在 isolated work 副本创建后复制进去（例如被 .gitignore 的 pages）。 */
  setup?: Array<{ from: string; to: string }>;
  /** 人工授权：unshare 不可用时仍执行 generate（报告标注未断网）。 */
  allowUnisolated?: boolean;
  /** 从已有 run 的 checkpoint 续跑；提供时复用其工作副本与计划。 */
  resumeRunId?: string;
}

export interface RunResult {
  runId: string;
  verdict: "pass" | "fail";
  attempts: number;
  replans: number;
  terminatedReason?: FailureCode;
  runPath: string;
  workPath: string;
  mode: WorkspaceMode;
}

type NextAction = "plan" | "code" | "generate" | "test" | "done" | "failed";

/** 计划路径写错时最多免费重试几次；不消耗内容 replan。 */
const MAX_PLAN_GUARD_RETRIES = 2;

const RunAnnotation = Annotation.Root({
  run: Annotation<RunState>(),
  next: Annotation<NextAction>(),
  codeFailure: Annotation<FailureCode | null>(),
  attemptBase: Annotation<string>(),
  h1: Annotation<HashSnapshot>(),
  stepsRun: Annotation<number>(),
  /** TOOL_DENIED 不计入 attempts，单独计数（§7）。 */
  denials: Annotation<number>(),
});

type GraphState = typeof RunAnnotation.State;

interface Context {
  input: RunTaskInput;
  workspace: Workspace;
  h0: HashSnapshot;
  runDir: string;
  limits: { maxAttemptsPerStep: number; maxReplans: number };
  verifyCommand: string;
  startedAt: number;
  tracking: CreatedFiles;
  /** 初始 inventory 的文件集合：授权/自动扩权只从这里选。 */
  repoFiles: readonly string[];
  /** planner 与 coder 共用的排序文件列表（A）。 */
  fileList: string[];
  /** 给 coder 直接看的 schema/DDL 摘要。 */
  schemaIndex: string;
  /** 给 coder 直接看的输入工件画像（HTML/JSONL/CSV/JSON）。 */
  artifactIndex: string;
  /** 每次模型/工具调用前的预算检查。 */
  budget: () => string | undefined;
  /** 80% 软闸只报告一次。 */
  budgetSoftReported: boolean;
  /** run 级只读缓存：跨 step 复用，写文件/回滚时失效。 */
  readCache: Map<string, string>;
  /** run 级读取次数：重复整文件读取只回笔记。 */
  readCounts: Map<string, number>;
  /** 初始 inventory 的测试文件：bootstrap 包路径校验用（B）。 */
  inventoryTestFiles: readonly string[];
  /** planner 给的全局约束，重试时必须原样带给 coder。 */
  constraints: string[];
  completed: string[];
  /** 已完成的真实步骤：重规划时作为前缀保留，不能从计划里删掉。 */
  completedSteps: PlanStep[];
  completedIds: Set<string>;
  /** 每个 step 只诊断一次，避免失败重试时重复烧模型。 */
  diagnosedSteps: Set<string>;
  /** 最近一次 debugger 定位文本；只对同一 step 生效。 */
  lastDiagnosis: string;
  lastDiagnosisStep: string;
  /** 计划里的跨文件契约（名字/定义/提供步骤）。 */
  contracts: Array<{ name: string; definition: string; stepId: string }>;
  /** re-bootstrap 只允许一次；只允许重写本次 run 新建的测试。 */
  rebootstrapUsed: boolean;
  allowTestRewrite: boolean;
  /** 同一组测试失败的重复计数；连续 N 次不变就停。 */
  selfCheckSignatures: Map<string, { key: string; count: number }>;
  /** 测试审查每个 bootstrap step 只做一次。 */
  reviewedSteps: Set<string>;
  lastReviewIssues: string;
  lastReviewStep: string;
  lastGoodSha: string;
  lastAttemptDiff: string;
  lastNeedMoreInfo: string;
  extraAuthorized: Map<string, string[]>;
  /** 已经因 verify 失败回退过一次的 verify step；同一计划内不再回退第二次。 */
  verifyRetried: Set<string>;
  /** plan_guard 的免费重试次数；不占内容 replan 预算。 */
  planGuardRetries: number;
  /** 续跑时继承的累计用量与成本；首次运行为空/0。 */
  usageBase: UsageSnapshot;
  costBase: number;
  /** 续跑首轮跳过 planner（计划已存在），避免重复规划。 */
  resumePlanSkipped: boolean;
  /** 原始仓库路径（写进 checkpoint，续跑不依赖它）。 */
  originalRepoPath: string;
  /** setup 复制项；续跑时补拷一次。 */
  setup: ReadonlyArray<{ from: string; to: string }>;
  resumed: boolean;
  emit: (type: EventType, data: Record<string, unknown>) => Promise<void>;
}

function formatRepoNotes(
  readCounts: ReadonlyMap<string, number>,
  readCache: ReadonlyMap<string, string>,
): string {
  return [...readCounts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 20)
    .map(([path, count]) => {
      const content = readCache.get(path);
      const lines = content === undefined ? 0 : Math.max(0, content.split("\n").length - 1);
      return `- ${path}（${lines} 行，已读 ${count} 次）`;
    })
    .join("\n");
}

export async function runTask(rawInput: RunTaskInput): Promise<RunResult> {
  resetUsage();
  const runsDir = rawInput.runsDir ?? rawInput.config.runsDir;
  const resume = rawInput.resumeRunId === undefined
    ? undefined
    : await readCheckpoint(join(runsDir, rawInput.resumeRunId));
  if (resume !== undefined) assertResumable(resume);

  const input: RunTaskInput = resume === undefined
    ? rawInput
    : {
        ...rawInput,
        task: resume.task,
        repoPath: resume.repoPath,
        mode: resume.mode,
        // 工作副本是按 checkpoint 里的命令建立的，续跑必须沿用。
        config: {
          ...rawInput.config,
          verify: { ...rawInput.config.verify, command: resume.verifyCommand },
          limits: {
            ...rawInput.config.limits,
            selfCheckCommand:
              rawInput.config.limits.selfCheckCommand ?? resume.selfCheckCommand,
            selfCheckTimeoutMs:
              rawInput.config.limits.selfCheckTimeoutMs ?? resume.selfCheckTimeoutMs,
          },
        },
        setup: resume.setup,
      };

  const log = await openRunLog({ runsDir, runId: resume?.runId, now: rawInput.now });
  const workspace = resume === undefined
    ? await prepareWorkspace({
        repoPath: input.repoPath,
        runsDir,
        runId: log.runId,
        mode: input.mode,
      })
    : await resumeWorkspace({
        workPath: resume.workPath,
        mode: resume.mode,
        branch: resume.branch,
        baselineSha: resume.baselineSha,
      });

  // setup 输入可能在 .gitignore 里（如 data/raw/pages），clone 不会带过来；
  // 在 work 副本创建后显式复制。续跑补拷一次，源已消失不阻断。
  for (const item of input.setup ?? []) {
    const target = join(workspace.workPath, item.to);
    await mkdir(dirname(target), { recursive: true });
    try {
      await cp(item.from, target, { recursive: true });
    } catch (error) {
      if (resume === undefined) throw error;
    }
  }

  const warnings = input.warnings ?? [];
  const emit = async (type: EventType, data: Record<string, unknown>): Promise<void> => {
    const event = await log.append(type, data);
    input.onEvent?.(event);
  };

  const inventory = await inventoryOf(workspace.workPath, input.config.verify.command);
  if (resume === undefined) {
    await emit("run_started", {
      task: input.task,
      repoPath: input.repoPath,
      workPath: workspace.workPath,
      mode: workspace.mode,
      inventory,
      warnings,
    });
  } else {
    await emit("run_resumed", {
      workPath: workspace.workPath,
      planSteps: resume.plan.length,
      previousCursor: resume.cursor,
      previousAttempts: resume.attempts,
      previousTerminatedReason: resume.terminatedReason,
      previousUsage: resume.usageTotal,
      previousCostCNY: resume.costCNYTotal,
    });
  }
  for (const code of warnings) {
    await emit("warning", { code });
  }

  const h0 = resume?.h0 ?? (await hashTestFiles(workspace.workPath));
  const startedAt = Date.now();
  const ctx: Context = {
    input,
    workspace,
    h0,
    runDir: dirname(log.path),
    limits: {
      maxAttemptsPerStep: input.config.limits.maxAttemptsPerStep,
      maxReplans: input.config.limits.maxReplans,
    },
    verifyCommand: input.config.verify.command,
    startedAt,
    tracking: { created: new Set(), hashes: new Map() },
    repoFiles: inventory.files.map((file) => file.path),
    fileList: inventory.files.map((file) => file.path),
    schemaIndex: "",
    artifactIndex: renderArtifactIndex(inventory.artifacts ?? []),
    budget: () =>
      budgetReason(
        {
          calls: usageSnapshot().calls,
          costCNY: usageCostCNY(usageSnapshot()),
          elapsedMs: Date.now() - startedAt,
        },
        input.config.limits,
      ),
    budgetSoftReported: false,
    readCache: new Map(),
    readCounts: new Map(),
    inventoryTestFiles:
      resume === undefined ? [...inventory.testFiles] : Object.keys(resume.h0),
    constraints: resume?.constraints ?? [],
    completed: resume?.completed ?? [],
    completedSteps: resume?.completedSteps ?? [],
    completedIds: new Set((resume?.completedSteps ?? []).map((step) => step.id)),
    diagnosedSteps: new Set(),
    lastDiagnosis: "",
    lastDiagnosisStep: "",
    contracts: resume === undefined ? [] : contractsOf(resume.plan),
    rebootstrapUsed: false,
    allowTestRewrite: false,
    selfCheckSignatures: new Map(),
    reviewedSteps: new Set(),
    lastReviewIssues: "",
    lastReviewStep: "",
    lastGoodSha: resume?.lastGoodSha ?? workspace.baselineSha,
    lastAttemptDiff: "",
    lastNeedMoreInfo: "",
    extraAuthorized: new Map(),
    verifyRetried: new Set(),
    planGuardRetries: 0,
    usageBase: resume?.usageTotal ?? emptyUsage(),
    costBase: resume?.costCNYTotal ?? 0,
    resumePlanSkipped: false,
    originalRepoPath: input.repoPath,
    setup: input.setup ?? [],
    resumed: resume !== undefined,
    emit,
  };

  // 续跑直接从 code 开始，planner 不会重排；文件排序/摘要仍要重建。
  if (resume !== undefined) {
    const ranked = await rankInventoryFromRepo(workspace.workPath, inventory, input.task);
    ctx.fileList = ranked.files.map((file) => file.path);
    ctx.schemaIndex = renderSchemaIndex(ranked.schemas, 6000);
    ctx.artifactIndex = renderArtifactIndex(ranked.artifacts ?? []);
  }

  const graph = buildGraph(ctx);
  const initial: GraphState = resume === undefined
    ? {
        run: initialRunState({
          runId: log.runId,
          task: input.task,
          repoPath: workspace.workPath,
        }),
        next: "plan",
        codeFailure: null,
        attemptBase: workspace.baselineSha,
        h1: h0,
        stepsRun: 0,
        denials: 0,
      }
    : {
        run: {
          runId: log.runId,
          task: resume.task,
          repoPath: workspace.workPath,
          plan: resume.plan,
          cursor: resume.cursor,
          // 续跑是一次新的尝试：attempts 从 0 开始，避免一上来就判死。
          attempts: 0,
          replans: resume.replans,
          status: "coding",
        },
        next: "code",
        codeFailure: null,
        attemptBase: resume.lastGoodSha,
        h1: resume.h1,
        stepsRun: resume.stepsRun,
        denials: resume.denials,
      };

  const final = (await graph.invoke(initial, { recursionLimit: 500 })) as GraphState;
  const run = final.run;
  const verdict = run.status === "done" ? "pass" : "fail";
  await writeRunCheckpoint(ctx, final, final.h1, final.stepsRun, final.denials);

  const currentUsage = usageSnapshot();
  const usage = mergeUsage(ctx.usageBase, currentUsage);
  const cost = ctx.costBase + usageCostCNY(currentUsage);
  await emit("run_finished", {
    verdict,
    attempts: run.attempts,
    replans: run.replans,
    reason: run.terminatedReason ?? null,
    message: run.lastFailure?.message ?? null,
    warnings,
    usage,
    costCNY: Number(cost.toFixed(4)),
  });

  return {
    runId: log.runId,
    verdict,
    attempts: run.attempts,
    replans: run.replans,
    terminatedReason: run.terminatedReason,
    runPath: log.path,
    workPath: workspace.workPath,
    mode: workspace.mode,
  };
}

/** 把当前可恢复状态写进 runs/<runId>/checkpoint.json。 */
async function writeRunCheckpoint(
  ctx: Context,
  state: GraphState,
  h1: HashSnapshot,
  stepsRun: number,
  denials: number,
): Promise<void> {
  const current = usageSnapshot();
  const checkpoint: Checkpoint = {
    version: 1,
    runId: state.run.runId,
    task: ctx.input.task,
    repoPath: ctx.originalRepoPath,
    workPath: ctx.workspace.workPath,
    mode: ctx.workspace.mode,
    ...(ctx.workspace.branch === undefined ? {} : { branch: ctx.workspace.branch }),
    baselineSha: ctx.workspace.baselineSha,
    h0: ctx.h0,
    h1,
    plan: state.run.plan,
    cursor: state.run.cursor,
    attempts: state.run.attempts,
    replans: state.run.replans,
    stepsRun,
    denials,
    completedSteps: ctx.completedSteps,
    completed: ctx.completed,
    constraints: ctx.constraints,
    lastGoodSha: ctx.lastGoodSha,
    verifyCommand: ctx.verifyCommand,
    verifyTimeoutMs: ctx.input.config.verify.timeoutMs,
    ...(ctx.input.config.limits.selfCheckCommand === undefined
      ? {}
      : { selfCheckCommand: ctx.input.config.limits.selfCheckCommand }),
    ...(ctx.input.config.limits.selfCheckTimeoutMs === undefined
      ? {}
      : { selfCheckTimeoutMs: ctx.input.config.limits.selfCheckTimeoutMs }),
    setup: [...ctx.setup],
    status:
      state.run.status === "done"
        ? "done"
        : state.run.status === "failed"
          ? "failed"
          : "running",
    terminatedReason: state.run.terminatedReason ?? null,
    usageTotal: mergeUsage(ctx.usageBase, current),
    costCNYTotal: Number((ctx.costBase + usageCostCNY(current)).toFixed(6)),
    updatedAt: new Date().toISOString(),
  };
  await writeCheckpoint(ctx.runDir, checkpoint);
}

/** 每个节点结束后落一份 checkpoint；进程被 kill 时最多丢当前节点。 */
function buildGraph(ctx: Context) {
  const persist = (
    fn: (state: GraphState) => Promise<Partial<GraphState>>,
  ) => async (state: GraphState): Promise<Partial<GraphState>> => {
    const partial = await fn(state);
    const merged: GraphState = {
      ...state,
      ...partial,
      run: { ...state.run, ...(partial.run ?? {}) },
    };
    await writeRunCheckpoint(ctx, merged, merged.h1, merged.stepsRun, merged.denials);
    return partial;
  };

  return new StateGraph(RunAnnotation)
    .addNode("plan", persist((state) => planNode(ctx, state)))
    .addNode("code", persist((state) => codeNode(ctx, state)))
    .addNode("generate", persist((state) => generateNode(ctx, state)))
    .addNode("test", persist((state) => testNode(ctx, state)))
    .addNode("done", () => ({}))
    .addNode("failed", () => ({}))
    .addEdge(START, "plan")
    .addConditionalEdges("plan", (state) => state.next, {
      code: "code",
      failed: "failed",
    })
    .addConditionalEdges("code", (state) => state.next, {
      test: "test",
      generate: "generate",
      code: "code",
      plan: "plan",
      failed: "failed",
    })
    .addConditionalEdges("generate", (state) => state.next, {
      test: "test",
      generate: "generate",
      plan: "plan",
      failed: "failed",
    })
    .addConditionalEdges("test", (state) => state.next, {
      code: "code",
      plan: "plan",
      done: "done",
      failed: "failed",
    })
    .addEdge("done", END)
    .addEdge("failed", END)
    .compile();
}

async function planNode(ctx: Context, state: GraphState): Promise<Partial<GraphState>> {
  // 续跑：计划已在 checkpoint 里，入图后直接回到 code；不重新调用 planner。
  if (ctx.resumed && !ctx.resumePlanSkipped && state.run.plan.length > 0) {
    ctx.resumePlanSkipped = true;
    return { run: { ...state.run, status: "coding" }, next: "code", codeFailure: null };
  }

  const replanning = state.run.lastFailure !== undefined && state.run.plan.length > 0;
  let run = state.run;

  await reportSoftBudget(ctx);
  const budgetStop = ctx.budget();
  if (budgetStop !== undefined) {
    return failed(
      { ...run, lastFailure: { code: "BUDGET_EXHAUSTED", message: budgetStop } },
      "BUDGET_EXHAUSTED",
    );
  }

  if (replanning) {
    if (run.replans >= ctx.limits.maxReplans) {
      return failed(run, run.lastFailure?.code ?? "BUDGET_EXHAUSTED");
    }
    run = bumpReplan(run);
    await ctx.emit("replan", {
      code: run.lastFailure?.code ?? "TEST_FAILED",
      replans: run.replans,
      reason: run.lastFailure?.message ?? null,
    });
  }

  let plan;
  let failure = run.lastFailure;
  let compaction = false;
  for (;;) {
    try {
      const inventory = await inventoryOf(ctx.workspace.workPath, ctx.verifyCommand);
      const ranked = await rankInventoryFromRepo(ctx.workspace.workPath, inventory, ctx.input.task);
      // planner 与 coder 共用这一份顺序，不再各自按字母序截断。
      ctx.fileList = ranked.files.map((file) => file.path);
      ctx.schemaIndex = renderSchemaIndex(ranked.schemas, 6000);
      ctx.artifactIndex = renderArtifactIndex(ranked.artifacts ?? []);
      // 重新扫描包含本次 run 新建的文件；计划校验必须用它，否则新建 router
      // 会被误判成“新 router 未注册 main.py”。
      ctx.repoFiles = inventory.files.map((file) => file.path);
      plan = await ctx.input.planner.plan({
        task: ctx.input.task,
        repoPath: ctx.workspace.workPath,
        inventory: ranked,
        completed: ctx.completed,
        compaction,
        maxSteps: ctx.input.config.limits.maxSteps,
        budget: ctx.budget,
        failure: failure
          ? { code: failure.code, summary: failure.message }
          : undefined,
      });
    } catch (error) {
      if (error instanceof BudgetExceededError) {
        return failed(
          { ...run, lastFailure: { code: "BUDGET_EXHAUSTED", message: error.message } },
          "BUDGET_EXHAUSTED",
        );
      }
      await ctx.emit("schema_violation", {
        phase: "plan",
        message: error instanceof Error ? error.message : String(error),
      });
      return failed(run, "SCHEMA_VIOLATION");
    }

    if (plan.steps.length === 0) return failed(run, "BUDGET_EXHAUSTED");
    if (plan.steps.length > ctx.input.config.limits.maxSteps) {
      const reason = `计划 ${plan.steps.length} 步超过 maxSteps ${ctx.input.config.limits.maxSteps}`;
      if (!compaction) {
        // 先免费让 planner 压缩重排一次，不直接把复杂任务判死。
        compaction = true;
        failure = { code: "BUDGET_EXHAUSTED", message: reason };
        await ctx.emit("replan", {
          code: "BUDGET_EXHAUSTED",
          replans: run.replans,
          reason,
          free: true,
        });
        continue;
      }
      return failed(run, "BUDGET_EXHAUSTED");
    }

    // B：整份计划先校验文件，坏计划不执行任何一步。
    const check = validatePlanFiles(plan, ctx.repoFiles, ctx.inventoryTestFiles);
    if (check.ok) {
      ctx.planGuardRetries = 0;
      break;
    }

    await ctx.emit("schema_violation", {
      phase: "plan_guard",
      stepId: check.stepId,
      files: check.files,
      message: check.reason,
    });

    // 路径写错属于计划校验问题，先给免费重试；不要吃掉内容 replan 预算。
    if (ctx.planGuardRetries < MAX_PLAN_GUARD_RETRIES) {
      ctx.planGuardRetries += 1;
      failure = { code: "SCHEMA_VIOLATION", message: check.reason };
      await ctx.emit("replan", {
        code: "SCHEMA_VIOLATION",
        replans: run.replans,
        reason: check.reason,
        free: true,
      });
      continue;
    }

    if (run.replans >= ctx.limits.maxReplans) {
      return failed(run, "SCHEMA_VIOLATION");
    }
    run = bumpReplan(run);
    failure = { code: "SCHEMA_VIOLATION", message: check.reason };
    await ctx.emit("replan", {
      code: "SCHEMA_VIOLATION",
      replans: run.replans,
      reason: check.reason,
    });
  }
  await ctx.emit("plan_proposed", {
    steps: plan.steps.map((step) => ({
      id: step.id,
      kind: step.kind,
      title: step.title,
      intent: step.intent,
      files: step.files,
      ...(step.provides === undefined ? {} : { provides: step.provides }),
      ...(step.consumes === undefined ? {} : { consumes: step.consumes }),
      ...(step.command === undefined ? {} : { command: step.command }),
      ...(step.outputs === undefined ? {} : { outputs: step.outputs }),
    })),
    constraints: plan.constraints,
    ...auditPlan(plan, ctx.inventoryTestFiles),
  });

  ctx.constraints = [...plan.constraints];
  ctx.verifyRetried.clear();
  // 已完成的步骤作为前缀冻结在计划里；新计划只替换未完成部分。
  // 若 planner 复用了已完成步的 id，给新步加后缀而不是丢掉它。
  const usedIds = new Set(ctx.completedSteps.map((step) => step.id));
  const freshSteps = plan.steps.map((step) => {
    if (!usedIds.has(step.id)) {
      usedIds.add(step.id);
      return step;
    }
    let id = `${step.id}-replan`;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${step.id}-replan-${suffix}`;
      suffix += 1;
    }
    usedIds.add(id);
    return { ...step, id };
  });
  const mergedSteps = [...ctx.completedSteps, ...freshSteps];
  ctx.contracts = contractsOf(mergedSteps);
  return {
    run: {
      ...restartWithPlan(run, mergedSteps),
      cursor: ctx.completedSteps.length,
    },
    next: "code",
    codeFailure: null,
  };
}

/** 单个 edit 的 guard / 自动扩权 / tracking；tool loop 与旧 edits 路径共用。 */
async function applyEditWithGuards(ctx: Context, step: PlanStep, edit: Edit): Promise<void> {
  const authorizedFiles = [...step.files, ...(ctx.extraAuthorized.get(step.id) ?? [])];
  try {
    await writeFileTool({
      repoRoot: ctx.workspace.workPath,
      authorizedFiles,
      stage: step.kind,
      edit,
      tracking: ctx.tracking,
      allowTestRewrite: ctx.allowTestRewrite,
    });
  } catch (error) {
    const path = normalizeRelative(edit.path);
    const canExpand =
      error instanceof ToolError &&
      error.code === "TOOL_DENIED" &&
      path !== undefined &&
      (ctx.repoFiles.includes(path) || ctx.tracking.created.has(path)) &&
      !isTestFile(path);
    if (!canExpand || path === undefined) throw error;
    // 授权跟着探索走：inventory 内的非测试文件，首次写入即批准并审计
    const extra = ctx.extraAuthorized.get(step.id) ?? [];
    if (!extra.includes(path)) {
      ctx.extraAuthorized.set(step.id, [...extra, path]);
      await ctx.emit("authorize", { stepId: step.id, accepted: [path], rejected: [], auto: true });
    }
    await writeFileTool({
      repoRoot: ctx.workspace.workPath,
      authorizedFiles: [...authorizedFiles, path],
      stage: step.kind,
      edit,
      tracking: ctx.tracking,
      allowTestRewrite: ctx.allowTestRewrite,
    });
  }
  const relative = normalizeRelative(edit.path);
  if (relative !== undefined) ctx.readCache.delete(relative);
  await ctx.emit("edit_applied", {
    stepId: step.id,
    path: edit.path,
    op: edit.op,
    reason: edit.reason,
  });
}

/** 80% 软闸：只发一次事件，不改变执行。 */
async function reportSoftBudget(ctx: Context): Promise<void> {
  if (ctx.budgetSoftReported) return;
  const usage = usageSnapshot();
  const elapsedMs = Date.now() - ctx.startedAt;
  const reason = budgetSoftReason(
    { calls: usage.calls, costCNY: usageCostCNY(usage), elapsedMs },
    ctx.input.config.limits,
  );
  if (reason === undefined) return;
  ctx.budgetSoftReported = true;
  await ctx.emit("budget_soft", {
    reason,
    calls: usage.calls,
    costCNY: Number(usageCostCNY(usage).toFixed(4)),
    elapsedMs,
  });
}

async function codeNode(ctx: Context, state: GraphState): Promise<Partial<GraphState>> {
  let run = state.run;
  const stepsRun = state.stepsRun + 1;

  // maxSteps 限制的是计划步数，不是 step 的重试次数；重试不能偷走下一步预算。
  if (run.cursor >= ctx.input.config.limits.maxSteps) return failed(run, "BUDGET_EXHAUSTED");

  const step = run.plan[run.cursor];
  if (step === undefined) return failed(run, "BUDGET_EXHAUSTED");
  await reportSoftBudget(ctx);
  const budgetStop = ctx.budget();
  // generate/verify 不再大量调模型：即使到 hard cap 也允许收尾，避免“只差验收被砍”。
  if (budgetStop !== undefined && step.kind !== "generate" && step.kind !== "verify") {
    return failed(
      {
        ...run,
        lastFailure: {
          code: "BUDGET_EXHAUSTED",
          message: `${budgetStop}；停在 ${step.id}`,
        },
      },
      "BUDGET_EXHAUSTED",
    );
  }

  const hasLaterFeature = run.plan
    .slice(run.cursor + 1)
    .some((candidate) => candidate.kind === "feature" && candidate.files.length > 0);

  // B：计划落地后、进入 code 前校验文件；坏计划立刻回 planner，不消耗 coder。
  const planCheck = validateStepFiles(step, ctx.repoFiles, ctx.inventoryTestFiles);
  if (!planCheck.ok) {
    await ctx.emit("schema_violation", {
      phase: "plan_guard",
      stepId: step.id,
      files: step.files,
      message: planCheck.reason,
    });
    return {
      run: {
        ...run,
        lastFailure: { code: "SCHEMA_VIOLATION", message: planCheck.reason },
      },
      next: "plan",
      codeFailure: "SCHEMA_VIOLATION",
      attemptBase: state.attemptBase,
      stepsRun: state.stepsRun,
    };
  }

  // verify 已经回退过一次 feature：这次是最后的复核，占用最后一个 attempt；
  // 不再把 attempts 消耗在空的 verify 步上反复重跑同一命令。
  if (step.kind === "verify" && step.files.length === 0 && ctx.verifyRetried.has(step.id)) {
    run = { ...run, attempts: Math.max(run.attempts, ctx.limits.maxAttemptsPerStep - 1) };
  }

  await ctx.emit("step_started", {
    stepId: step.id,
    kind: step.kind,
    cursor: run.cursor,
    files: step.files,
  });

  const attemptBase = await commitAll(ctx.workspace.workPath, `baseline: ${step.id}`);
  const trackingBefore = {
    created: new Set(ctx.tracking.created),
    hashes: new Map(ctx.tracking.hashes),
  };
  run = bumpAttempt(startStep(run, run.cursor));

  if (step.kind === "verify") {
    return { run, next: "test", attemptBase, codeFailure: null, stepsRun };
  }
  if (step.kind === "generate") {
    // generate 自己 bump attempts 并提交基线
    return { run: { ...run, attempts: Math.max(0, run.attempts - 1) }, next: "generate", attemptBase, codeFailure: null, stepsRun };
  }

  let codeFailure: FailureCode | null = null;
  try {
    const bootstrapTemplate = step.kind === "bootstrap"
      ? await findBootstrapTemplate({
          repoPath: ctx.workspace.workPath,
          task: ctx.input.task,
          step,
          files: ctx.repoFiles,
        })
      : undefined;

    // 只有最后一个 feature 才用目标测试做步内自检；中间 feature 依赖后续步骤，
    // 提前跑会必然失败。中间步骤退回 compile 等全局自检。
    // 最终 feature 的自检必须用 harness 的验收命令：planner 可能写相对路径或
    // 当前 PATH 里不存在的命令（例如 go test），不能让它覆盖真实验收。
    const hasSession = ctx.input.coder.session !== undefined;
    const stepCheck = step.kind === "feature" && !hasLaterFeature && hasSession
      ? ctx.verifyCommand
      : undefined;
    const baseCheck = stepCheck ?? ctx.input.config.limits.selfCheckCommand;
    const selfCheckCommand = baseCheck === undefined
      ? undefined
      : narrowCheck(baseCheck, run.lastFailure);
    const selfCheckTimeoutMs = stepCheck === undefined
      ? (ctx.input.config.limits.selfCheckTimeoutMs ?? 60_000)
      : ctx.input.config.verify.timeoutMs;

    let toolCheckTurn = 0;
    const coderTools: CoderTools = {
      applyEdit: async (edit) => {
        // 限流针对单次 apply_edit 的输出大小；多轮增量写同一文件不能被累计误杀。
        const chars = edit.newText?.length ?? 0;
        if (chars > ctx.input.config.limits.maxEditCharsPerCall) {
          throw new ToolError(
            "OUTPUT_TOO_LARGE",
            `单次 apply_edit 超过 ${ctx.input.config.limits.maxEditCharsPerCall} 字符；请拆成多次 append`,
          );
        }
        await applyEditWithGuards(ctx, step, edit);
      },
      runCheck: async () => {
        if (selfCheckCommand === undefined) {
          return {
            command: "(no check)",
            exitCode: 0,
            passed: true,
            failures: [],
            durationMs: 0,
            output: "未配置目标检查；请直接应用 edits，由 harness 验收",
          };
        }
        const check = await ctx.input.tester.verify({
          repoPath: ctx.workspace.workPath,
          command: selfCheckCommand,
          allowedCommands: [selfCheckCommand],
          timeoutMs: selfCheckTimeoutMs,
        });
        toolCheckTurn += 1;
        await ctx.emit("self_check", {
          stepId: step.id,
          command: selfCheckCommand,
          exitCode: check.exitCode,
          passed: check.passed,
          output: check.output?.slice(-1500) ?? "",
          turn: toolCheckTurn,
          source: "coder_tool",
        });
        return check;
      },
      authorize: async (paths) => {
        const current = [...step.files, ...(ctx.extraAuthorized.get(step.id) ?? [])];
        const authorizable = [...ctx.repoFiles, ...ctx.tracking.created];
        const decision = approveAuthorize(paths, authorizable, current);
        if (decision.accepted.length > 0) {
          ctx.extraAuthorized.set(step.id, [
            ...(ctx.extraAuthorized.get(step.id) ?? []),
            ...decision.accepted,
          ]);
        }
        await ctx.emit("authorize", {
          stepId: step.id,
          accepted: decision.accepted,
          rejected: decision.rejected,
        });
        return decision;
      },
      trace: async (name, data) => {
        await ctx.emit("tool_call", { stepId: step.id, name, ...data });
      },
    };

    const coderInput = {
      task: ctx.input.task,
      repoPath: ctx.workspace.workPath,
      step,
      constraints: (() => {
        const constraints = [...ctx.constraints];
        if (ctx.allowTestRewrite) {
          constraints.push(
            "本次失败只涉及本次 run 新建的测试：可以重写这些测试（只限自己新建的），不要修改已有测试；重写后必须仍能在 baseline 上失败（红）。",
          );
        }
        if (ctx.lastReviewStep === step.id && ctx.lastReviewIssues !== "") {
          constraints.push(`测试审查问题：${ctx.lastReviewIssues}`);
        }
        return constraints;
      })(),
      attempt: run.attempts,
      repoFiles: ctx.fileList,
      bootstrapTemplate,
      schemaIndex: ctx.schemaIndex,
      dataIndex: ctx.artifactIndex,
      budget: ctx.budget,
      coderTools,
      readCache: ctx.readCache,
      readCounts: ctx.readCounts,
      repoNotes: formatRepoNotes(ctx.readCounts, ctx.readCache),
      isContinuation: run.plan
        .slice(0, run.cursor)
        .some((previous) => previous.files.some((file) => step.files.includes(file))),
      previousFailure: run.lastFailure
        ? {
            code: run.lastFailure.code,
            detail: run.lastFailure.detail,
            diff: await diffSince(ctx.workspace.workPath, attemptBase),
          }
        : undefined,
      diagnosis:
        ctx.lastDiagnosisStep === step.id && ctx.lastDiagnosis !== ""
          ? ctx.lastDiagnosis
          : undefined,
      contracts: ctx.contracts,
    };

    const session = ctx.input.coder.session?.(coderInput);
    let result = session === undefined
      ? await ctx.input.coder.code(coderInput)
      : await session.next(coderInput, undefined);

    const requestAfterAuthorize = async (accepted: readonly string[]) => {
      const hint = `已授权：${accepted.join(", ")}；请直接输出 edits`;
      return session === undefined
        ? ctx.input.coder.code({ ...coderInput, constraints: [...ctx.constraints, hint] })
        : session.next(coderInput, hint);
    };

    // 两段式：只申请、没写代码 → 批准后在同一轮内再问一次。
    const resolveAuthorize = async (initial: typeof result): Promise<typeof result> => {
      let current = initial;
      let requested = 0;
      for (;;) {
        if (current.needMoreInfo !== undefined) return current;
        const requestedPaths = current.authorize === undefined
          ? []
          : Array.isArray(current.authorize)
            ? current.authorize
            : current.authorize.paths;
        if (requestedPaths.length === 0) return current;
        if (requested >= 2) return current;
        const currentFiles = [...step.files, ...(ctx.extraAuthorized.get(step.id) ?? [])];
        const authorizable = [...ctx.repoFiles, ...ctx.tracking.created];
        const decision = approveAuthorize(requestedPaths, authorizable, currentFiles);
        if (decision.accepted.length > 0) {
          ctx.extraAuthorized.set(step.id, [
            ...(ctx.extraAuthorized.get(step.id) ?? []),
            ...decision.accepted,
          ]);
        }
        await ctx.emit("authorize", {
          stepId: step.id,
          accepted: decision.accepted,
          rejected: decision.rejected,
        });
        if (current.edits.length > 0 || decision.accepted.length === 0) return current;
        requested += 1;
        current = await requestAfterAuthorize(decision.accepted);
      }
    };

    if (session !== undefined && selfCheckCommand === undefined) {
      // 有 session 却没有检查命令：不能把“没检查”静默当通过。
      codeFailure = "COMPILE_ERROR";
      run = {
        ...run,
        lastFailure: {
          code: "COMPILE_ERROR",
          message: "缺少 selfCheckCommand，无法在步内自检",
        },
      };
    } else {
      for (let turn = 1; ; turn += 1) {
        result = await resolveAuthorize(result);

        if (result.needMoreInfo !== undefined) {
          codeFailure = "INFO_INSUFFICIENT";
          ctx.lastNeedMoreInfo = result.needMoreInfo;
          break;
        }

        const totalChars = result.edits.reduce(
          (sum, edit) => sum + (edit.newText?.length ?? 0),
          0,
        );
        if (totalChars > ctx.input.config.limits.maxEditCharsPerCall) {
          codeFailure = "OUTPUT_TOO_LARGE";
          break;
        }

        for (const edit of result.edits) {
          await applyEditWithGuards(ctx, step, edit);
        }

        if (selfCheckCommand === undefined) {
          // 旧路径：没有 session 的 coder 仍然“一次交补丁”，由正式验收兜底。
          break;
        }

        // 窄自检：正式验收前先跑目标检查，失败信息进下一轮。
        const check = await ctx.input.tester.verify({
          repoPath: ctx.workspace.workPath,
          command: selfCheckCommand,
          allowedCommands: [selfCheckCommand],
          timeoutMs: selfCheckTimeoutMs,
        });
        await ctx.emit("self_check", {
          stepId: step.id,
          command: selfCheckCommand,
          exitCode: check.exitCode,
          passed: check.passed,
          failures: check.failures.slice(0, 20),
          output: check.output?.slice(-1500) ?? "",
          turn,
        });
        if (check.passed) break;

        const signature =
          check.failures
            .map((failure) => failure.test)
            .sort()
            .join("|") || `exit:${check.exitCode}`;
        const previousSignature = ctx.selfCheckSignatures.get(step.id);
        const repeatCount =
          previousSignature?.key === signature ? previousSignature.count + 1 : 1;
        ctx.selfCheckSignatures.set(step.id, { key: signature, count: repeatCount });
        if (repeatCount >= 5) {
          codeFailure = "NO_PROGRESS";
          ctx.lastAttemptDiff = await diffSince(ctx.workspace.workPath, ctx.lastGoodSha);
          run = {
            ...run,
            lastFailure: {
              code: "NO_PROGRESS",
              message: `同一组测试连续失败 ${repeatCount} 次，停止重复尝试`,
              detail: check,
            },
          };
          await ctx.emit("no_progress", {
            stepId: step.id,
            count: repeatCount,
            failures: check.failures.slice(0, 10),
          });
          break;
        }

        // tool loop 里的自检失败不会走 codeNode 的失败出口；在这里也做一次定位，
        // 否则 debugger 永远看不到 transfer 这类“同一步反复自检失败”的模式。
        let diagnosisText = "";
        if (session !== undefined) {
          const diagnosis = await diagnoseFailure(ctx, step, "COMPILE_ERROR", {
            code: "COMPILE_ERROR",
            detail: check,
          });
          if (diagnosis !== undefined) {
            ctx.lastDiagnosis = diagnosis;
            ctx.lastDiagnosisStep = step.id;
            diagnosisText = `\n\n失败定位：\n${diagnosis}`;
          }
        }

        if (session !== undefined && turn < ctx.input.config.limits.maxSelfChecks) {
          const observation = `${formatCheckObservation(check)}${diagnosisText}`;
          await ctx.emit("self_check_continue", {
            stepId: step.id,
            turn,
            sessionExists: true,
            observationLength: observation.length,
          });
          // 关键：第一个参数永远是 coderInput，observation 只能在第二个参数。
          result = await session.next(coderInput, observation);
          continue;
        }

        codeFailure = "COMPILE_ERROR";
        ctx.lastAttemptDiff = await diffSince(ctx.workspace.workPath, ctx.lastGoodSha);
        run = { ...run, lastFailure: { code: "COMPILE_ERROR", detail: check } };
        break;
      }

      if (codeFailure === null) {
        await commitAll(ctx.workspace.workPath, `attempt: ${step.id} try-${run.attempts}`);
      }
    }
  } catch (error) {
    codeFailure =
      error instanceof ToolError
        ? error.code
        : error instanceof BudgetExceededError
          ? "BUDGET_EXHAUSTED"
          : "SCHEMA_VIOLATION";
    const message = error instanceof Error ? error.message : String(error);
    await ctx.emit("schema_violation", {
      stepId: step.id,
      phase: "code",
      code: codeFailure,
      message,
      details: error instanceof ToolError ? (error.details ?? {}) : {},
    });
    run = { ...run, lastFailure: { code: codeFailure, message } };
  }

  if (codeFailure !== null) {
    await resetHard(ctx.workspace.workPath, attemptBase);
    ctx.tracking.created = trackingBefore.created;
    ctx.tracking.hashes = trackingBefore.hashes;
    ctx.readCache.clear();
    ctx.readCounts.clear();
    // 预算耗尽必须立即终止：不能回到 code 再烧一轮。
    if (codeFailure === "BUDGET_EXHAUSTED") return failed(run, codeFailure);
    if (codeFailure === "OUTPUT_TOO_LARGE") {
      run = {
        ...run,
        attempts: Math.max(0, run.attempts - 1),
        lastFailure: {
          code: codeFailure,
          message: `单次 edits 超过 ${ctx.input.config.limits.maxEditCharsPerCall} 字符；请拆成更小步骤或改用 append 分段写`,
        },
      };
      if (run.replans < ctx.limits.maxReplans) {
        return { run, next: "plan", codeFailure, attemptBase, stepsRun };
      }
      return failed(run, codeFailure);
    }
    let denials = state.denials;
    if (codeFailure === "TOOL_DENIED") {
      // §7：越权不计 attempts，最多纠正一次
      run = { ...run, attempts: Math.max(0, run.attempts - 1), lastFailure: { code: codeFailure } };
      denials += 1;
    } else {
      run = {
        ...run,
        lastFailure: {
          code: codeFailure,
          message:
            codeFailure === "INFO_INSUFFICIENT"
              ? ctx.lastNeedMoreInfo
              : run.lastFailure?.message,
        },
      };
    }
    const next = codeFailure === "TOOL_DENIED"
      ? (denials <= 1 ? "code" : "failed")
      : routeFailure(run, codeFailure, ctx.limits);
    if (next === "code") {
      const diagnosis = await diagnoseFailure(ctx, step, codeFailure, run.lastFailure);
      if (diagnosis !== undefined) {
        ctx.lastDiagnosis = diagnosis;
        ctx.lastDiagnosisStep = step.id;
      }
      await ctx.emit("retry", {
        stepId: step.id,
        code: codeFailure,
        attempt: run.attempts,
        max: ctx.limits.maxAttemptsPerStep,
        message: run.lastFailure?.message ?? null,
      });
    }
    if (next === "failed") return failed(run, codeFailure);
    return { run, next, codeFailure, attemptBase, stepsRun, denials };
  }

  return { run, next: "test", attemptBase, codeFailure: null, stepsRun };
}

/** 辅助模型调用（debugger/reviewer）在预算 80% 后跳过，避免把硬闸推爆。 */
function auxiliaryBudgetBlocked(ctx: Context): boolean {
  const usage = usageSnapshot();
  return (
    budgetSoftReason(
      {
        calls: usage.calls,
        costCNY: usageCostCNY(usage),
        elapsedMs: Date.now() - ctx.startedAt,
      },
      ctx.input.config.limits,
      0.8,
    ) !== undefined
  );
}

/** 失败后调用一次 debugger：定位可疑文件并自动扩展本步授权。 */
async function diagnoseFailure(
  ctx: Context,
  step: PlanStep,
  code: FailureCode,
  failure: Failure | undefined,
): Promise<string | undefined> {
  if (ctx.input.debugger === undefined) return undefined;
  if (ctx.diagnosedSteps.has(step.id)) return undefined;
  if (auxiliaryBudgetBlocked(ctx)) return undefined;
  const detail = failure?.detail;
  if (detail === undefined && (failure?.message === undefined || failure.message === "")) {
    return undefined;
  }
  ctx.diagnosedSteps.add(step.id);
  try {
    const result = await ctx.input.debugger.diagnose({
      task: ctx.input.task,
      repoPath: ctx.workspace.workPath,
      step,
      failure: {
        code,
        ...(failure?.message === undefined ? {} : { message: failure.message }),
        ...(detail === undefined ? {} : { failures: detail.failures, output: detail.output }),
      },
      changedFiles: [
        ...new Set([...ctx.completedSteps.flatMap((item) => item.files), ...ctx.tracking.created]),
      ],
      currentFiles: step.files,
      repoFiles: ctx.fileList,
      budget: ctx.budget,
    });
    const suspects = result.suspectFiles
      .map((path) => normalizeRelative(path))
      .filter(
        (path): path is string =>
          path !== undefined &&
          (ctx.repoFiles.includes(path) || ctx.tracking.created.has(path)) &&
          !isTestFile(path),
      );
    const already = [...step.files, ...(ctx.extraAuthorized.get(step.id) ?? [])];
    const accepted = suspects.filter((path) => !already.includes(path));
    if (accepted.length > 0) {
      ctx.extraAuthorized.set(step.id, [...(ctx.extraAuthorized.get(step.id) ?? []), ...accepted]);
      await ctx.emit("authorize", {
        stepId: step.id,
        accepted,
        rejected: [],
        source: "diagnose",
      });
    }
    await ctx.emit("diagnose", {
      stepId: step.id,
      suspectFiles: suspects,
      accepted,
      reasoning: result.reasoning.slice(0, 1500),
    });
    return [
      suspects.length > 0 ? `可疑文件：${suspects.join(", ")}` : "没有高置信度可疑文件",
      result.reasoning.slice(0, 1200),
    ].join("\n");
  } catch (error) {
    await ctx.emit("diagnose", {
      stepId: step.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

async function generateNode(ctx: Context, state: GraphState): Promise<Partial<GraphState>> {
  let run = bumpAttempt(startStep(state.run, state.run.cursor));
  const step = run.plan[run.cursor];
  if (step === undefined || step.kind !== "generate" || step.command === undefined) {
    return failed(run, "SCRIPT_FAILED");
  }

  const attemptBase = await commitAll(ctx.workspace.workPath, `baseline: ${step.id}`);
  const result = await runScript({
    repoRoot: ctx.workspace.workPath,
    runDir: ctx.runDir,
    command: step.command,
    outputs: step.outputs ?? [],
    network: step.network ?? false,
    timeoutMs: step.timeoutMs ?? 120_000,
    allowUnisolated: ctx.input.allowUnisolated,
  });

  await ctx.emit("script_run", {
    stepId: step.id,
    command: step.command,
    cwd: ctx.workspace.workPath,
    exitCode: result.ok ? result.exitCode : -1,
    durationMs: result.ok ? result.durationMs : 0,
    stdoutSummary: result.ok ? result.stdoutSummary : result.detail,
    changedPaths: result.ok ? result.changedPaths : (result.changedPaths ?? []),
    network: result.network,
    unisolated: result.ok ? result.unisolated : false,
    reason: result.ok ? null : result.reason,
  });

  if (result.ok) return { run, next: "test", attemptBase };

  await resetHard(ctx.workspace.workPath, attemptBase);
  // 失败详情必须进 lastFailure：重规划时 planner 才能看到哪些路径越界、
  // 命令退出码是什么；否则它只会重复同一份 outputs 再失败一次。
  const detail = result.ok === false ? result.detail : undefined;
  run = { ...run, lastFailure: { code: "SCRIPT_FAILED", message: detail } };
  if (step.network !== true && result.ok === false && result.reason === "network_isolation_unavailable") {
    return failed(run, "SCRIPT_FAILED");
  }
  if (result.ok === false && result.kind === "infra") {
    return failed(run, "SCRIPT_FAILED");
  }
  if (run.attempts < 2) {
    await ctx.emit("retry", {
      stepId: step.id,
      code: "SCRIPT_FAILED",
      attempt: run.attempts,
      max: 2,
      message: detail ?? null,
    });
    return { run, next: "generate", attemptBase };
  }
  if (run.replans < ctx.limits.maxReplans) {
    return { run, next: "plan" };
  }
  return failed(run, "SCRIPT_FAILED");
}

async function testNode(ctx: Context, state: GraphState): Promise<Partial<GraphState>> {
  let run = state.run;
  const step = run.plan[run.cursor];
  if (step === undefined) return failed(run, "BUDGET_EXHAUSTED");

  // 中间 feature 步不跑全量验收：只有 verify 步、最后一步、或自带 verify 的步才跑。
  const isFinal = run.cursor === run.plan.length - 1;
  const stepVerify = step.verify ?? [];
  const hasLaterFeature = run.plan
    .slice(run.cursor + 1)
    .some((candidate) => candidate.kind === "feature" && candidate.files.length > 0);
  if (step.kind === "feature" && !isFinal && (stepVerify.length === 0 || hasLaterFeature)) {
    await ctx.emit("verdict", { stepId: step.id, verdict: "pass", skippedAcceptance: true });
    rememberCompleted(ctx, step);
    return {
      run: {
        ...run,
        cursor: run.cursor + 1,
        attempts: 0,
        lastFailure: undefined,
        status: "coding",
      },
      next: "code",
    };
  }

  const acceptance =
    step.kind === "bootstrap" || step.kind === "verify" || isFinal
      ? [ctx.verifyCommand]
      : stepVerify;
  const results = [];
  for (const command of acceptance) {
    results.push(
      await ctx.input.tester.verify({
        repoPath: ctx.workspace.workPath,
        command,
        allowedCommands: [command],
        timeoutMs: ctx.input.config.verify.timeoutMs,
      }),
    );
  }
  const verifyResult = {
    command: acceptance.join(" && "),
    exitCode: results.find((item) => !item.passed)?.exitCode ?? 0,
    passed: results.every((item) => item.passed),
    failures: results.flatMap((item) => item.failures),
    durationMs: results.reduce((sum, item) => sum + item.durationMs, 0),
    output: results.map((item) => item.output ?? "").filter((item) => item !== "").join("\n").slice(-3000),
  };
  await ctx.emit("test_run", {
    stepId: step.id,
    command: verifyResult.command,
    exitCode: verifyResult.exitCode,
    passed: verifyResult.passed,
    failures: verifyResult.failures,
    durationMs: verifyResult.durationMs,
    output: verifyResult.output?.slice(-1500) ?? "",
  });

  ctx.lastAttemptDiff = await diffSince(ctx.workspace.workPath, ctx.lastGoodSha);
  const snapshot = await hashTestFiles(ctx.workspace.workPath);
  const addedTests = diffSnapshots(ctx.h0, snapshot).added.filter((path) => isTestFile(path));

  if (step.kind === "bootstrap") {
    return testBootstrap(ctx, run, step.id, verifyResult, snapshot, state);
  }

  const h1Check = ctx.allowTestRewrite
    ? verifyH1(
        pickSnapshot(state.h1, Object.keys(ctx.h0)),
        pickSnapshot(snapshot, Object.keys(ctx.h0)),
      )
    : verifyH1(state.h1, snapshot);
  if (!h1Check.ok) {
    await ctx.emit("verdict", { stepId: step.id, verdict: "fail", code: "TEST_TAMPERED" });
    return failed(run, "TEST_TAMPERED");
  }

  const failure: Failure | undefined = verifyResult.passed
    ? undefined
    : { code: classifyVerifyFailure(verifyResult), detail: verifyResult };
  await ctx.emit("verdict", {
    stepId: step.id,
    verdict: verifyResult.passed ? "pass" : "fail",
    code: failure?.code ?? null,
  });

  if (failure !== undefined) {
    // 失败只落在本次 run 自己新增的测试上：允许一次受控 re-bootstrap。
    const onlyAdded = await failuresOnlyInAddedTests(
      ctx.workspace.workPath,
      addedTests,
      Object.keys(ctx.h0),
      failure.detail?.failures ?? [],
    );
    const rewriteTarget =
      step.kind === "verify" && step.files.length === 0
        ? retryFeatureFor(run, step)
        : { step, index: run.cursor };
    if (onlyAdded && !ctx.rebootstrapUsed && rewriteTarget !== undefined) {
      ctx.rebootstrapUsed = true;
      ctx.allowTestRewrite = true;
      const target = rewriteTarget.step;
      const current = ctx.extraAuthorized.get(target.id) ?? [];
      const extra = addedTests.filter(
        (path) => !target.files.includes(path) && !current.includes(path),
      );
      if (extra.length > 0) {
        ctx.extraAuthorized.set(target.id, [...current, ...extra]);
      }
      await ctx.emit("rebootstrap", {
        stepId: target.id,
        tests: addedTests,
        reason: failure.code,
      });
      return {
        run: {
          ...run,
          cursor: rewriteTarget.index,
          attempts: 0,
          lastFailure: failure,
          status: "coding",
        },
        next: "code",
      };
    }

    // verify 本身没有文件可改：第一次失败回退到最近一个非空 feature 步，
    // 不在空 verify 步上反复消耗 attempts。
    const target = retryFeatureFor(run, step);
    if (target !== undefined && !ctx.verifyRetried.has(step.id)) {
      ctx.verifyRetried.add(step.id);
      await ctx.emit("retry", {
        stepId: target.step.id,
        code: failure.code,
        attempt: 1,
        max: ctx.limits.maxAttemptsPerStep,
        redirectedFrom: step.id,
      });
      return {
        run: {
          ...run,
          cursor: target.index,
          attempts: 0,
          lastFailure: failure,
          status: "coding",
        },
        next: "code",
      };
    }

    const next = routeFailure(run, failure.code, ctx.limits);
    if (next === "code" && step.files.length > 0) {
      const diagnosis = await diagnoseFailure(ctx, step, failure.code, failure);
      if (diagnosis !== undefined) {
        ctx.lastDiagnosis = diagnosis;
        ctx.lastDiagnosisStep = step.id;
      }
    }
    await ctx.emit("retry", {
      stepId: step.id,
      code: failure.code,
      attempt: run.attempts,
      max: ctx.limits.maxAttemptsPerStep,
    });
    if (next === "failed") return failed(run, failure.code);
    return { run: { ...run, lastFailure: failure }, next };
  }

  if (ctx.allowTestRewrite) {
    if (addedTests.length === 0) {
      await ctx.emit("verdict", { stepId: step.id, verdict: "fail", code: "INVALID_TEST" });
      return failed(run, "INVALID_TEST");
    }
    const red = await runRedCheck({
      stepId: step.id,
      workPath: ctx.workspace.workPath,
      runDir: ctx.runDir,
      baselineSha: ctx.workspace.baselineSha,
      addedTests,
      tester: ctx.input.tester,
      command: ctx.verifyCommand,
      timeoutMs: ctx.input.config.verify.timeoutMs,
      emit: ctx.emit,
    });
    const notCollected = red.exitCode === 4 && !addedTestObserved(red, addedTests);
    if (red.passed || notCollected) {
      await ctx.emit("verdict", { stepId: step.id, verdict: "fail", code: "INVALID_TEST" });
      return failed(run, "INVALID_TEST");
    }
    ctx.allowTestRewrite = false;
  }

  ctx.lastGoodSha = await commitAll(ctx.workspace.workPath, `step: ${step.id}`);
  rememberCompleted(ctx, step);

  const decision = decideAfterTest({ ...run, lastFailure: undefined }, ctx.limits);

  if (decision.next === "done") {
    await commitAll(ctx.workspace.workPath, `done: ${step.id}`);
    return { run: { ...run, status: "done" }, next: "done", h1: snapshot };
  }

  return {
    run: {
      ...run,
      cursor: decision.next === "code" ? (decision.cursor ?? run.cursor + 1) : run.cursor + 1,
      attempts: 0,
      lastFailure: undefined,
      status: "coding",
    },
    next: "code",
    h1: snapshot,
  };
}

async function testBootstrap(
  ctx: Context,
  run: RunState,
  stepId: string,
  verifyResult: VerifyResult,
  snapshot: HashSnapshot,
  state: GraphState,
): Promise<Partial<GraphState>> {
  const h0Check = verifyH0(ctx.h0, snapshot);
  if (!h0Check.ok) {
    await ctx.emit("verdict", { stepId, verdict: "fail", code: "TEST_TAMPERED" });
    return failed(run, "TEST_TAMPERED");
  }

  const addedTests = diffSnapshots(ctx.h0, snapshot).added.filter((path) => isTestFile(path));
  let bootstrapFailure: Failure | undefined;

  const compileBroken =
    verifyResult.output !== undefined &&
    /COMPILATION ERROR|cannot find symbol/i.test(verifyResult.output);
  const setupBroken = looksLikeSetupFailure(
    [verifyResult.output, ...verifyResult.failures.map((failure) => failure.message)]
      .filter((line): line is string => line !== undefined && line !== "")
      .join("\n"),
  );

  if (addedTests.length > 0 && (compileBroken || setupBroken)) {
    bootstrapFailure = { code: "INVALID_TEST", detail: verifyResult };
  } else if (addedTests.length === 0) {
    if (!verifyResult.passed) {
      bootstrapFailure = { code: classifyVerifyFailure(verifyResult), detail: verifyResult };
    }
  } else {
    // 红-绿的定义是“baseline 失败、当前/最终通过”，不是“当前必须失败”。
    // 这样先实现后写测试也能被正确验证，不需要强制 planner 顺序。
    const red = await runRedCheck({
      stepId,
      workPath: ctx.workspace.workPath,
      runDir: ctx.runDir,
      baselineSha: ctx.workspace.baselineSha,
      addedTests,
      tester: ctx.input.tester,
      command: ctx.verifyCommand,
      timeoutMs: ctx.input.config.verify.timeoutMs,
      emit: ctx.emit,
    });
    // pytest 的 exit 4 表示“没收集到测试/用法错误”，不能当成红。
    // 其它 runner 的普通断言失败可能只报测试名，不报文件路径，不能一概拒绝。
    const notCollected = red.exitCode === 4 && !addedTestObserved(red, addedTests);
    if (red.passed || notCollected) {
      bootstrapFailure = {
        code: "INVALID_TEST",
        ...(notCollected
          ? { message: "新增测试未被验收命令收集（baseline 没有真正跑到新增测试）" }
          : {}),
        detail: red,
      };
    }
  }

  if (bootstrapFailure !== undefined) {
    await ctx.emit("verdict", { stepId, verdict: "fail", code: bootstrapFailure.code });
    await resetHard(ctx.workspace.workPath, state.attemptBase);
    const next = routeFailure(run, bootstrapFailure.code, ctx.limits);
    if (next === "code") {
      await ctx.emit("retry", {
        stepId,
        code: bootstrapFailure.code,
        attempt: run.attempts,
        max: ctx.limits.maxAttemptsPerStep,
      });
    }
    if (next === "failed") return failed(run, bootstrapFailure.code);
    return { run: { ...run, lastFailure: bootstrapFailure }, next };
  }

  if (ctx.input.reviewer !== undefined && !ctx.reviewedSteps.has(stepId) && addedTests.length > 0) {
    ctx.reviewedSteps.add(stepId);
    if (!auxiliaryBudgetBlocked(ctx)) {
      try {
        const files: Array<{ path: string; content: string }> = [];
        for (const path of addedTests) {
          try {
            files.push({ path, content: await readFile(join(ctx.workspace.workPath, path), "utf8") });
          } catch {
            // 读不到就跳过
          }
        }
        const currentStep = run.plan[run.cursor];
        if (currentStep !== undefined) {
          const review = await ctx.input.reviewer.review({
            task: ctx.input.task,
            repoPath: ctx.workspace.workPath,
            step: currentStep,
            testFiles: files,
            budget: ctx.budget,
          });
          await ctx.emit("test_review", {
            stepId,
            issues: review.issues,
            missingCoverage: review.missingCoverage,
          });
          if (review.issues.length > 0 || review.missingCoverage.length > 0) {
            ctx.lastReviewIssues = [
              ...review.issues,
              ...review.missingCoverage.map((item) => `覆盖缺口：${item}`),
            ].join("；");
            ctx.lastReviewStep = stepId;
            return {
              run: {
                ...run,
                attempts: 0,
                lastFailure: {
                  code: "INVALID_TEST",
                  message: `测试审查：${ctx.lastReviewIssues}`,
                },
              },
              next: "code",
            };
          }
        }
      } catch (error) {
        await ctx.emit("test_review", {
          stepId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  if (run.cursor + 1 >= run.plan.length) {
    return failed(run, "INVALID_TEST");
  }

  await ctx.emit("verdict", {
    stepId,
    verdict: "pass",
    code: null,
    redGreen: addedTests.length,
  });
  const step = run.plan[run.cursor];
  if (step !== undefined) rememberCompleted(ctx, step);
  return {
    run: {
      ...run,
      cursor: run.cursor + 1,
      attempts: 0,
      lastFailure: undefined,
      status: "coding",
    },
    h1: snapshot,
    next: "code",
  };
}

export function narrowCheck(base: string, failure?: Failure): string {
  const tests = failure?.detail?.failures?.map((item) => item.test) ?? [];
  const first = tests[0];
  if (first === undefined) return base;
  if (base.includes("mvn")) {
    const cls = first.split(/[.:#]/)[0];
    return cls === undefined ? base : base.replace(/\s+compile$/, ` -Dtest=${cls} test`);
  }
  if (base.includes("pytest")) {
    const file = first.split("::")[0];
    return file === undefined ? base : `python3 -m pytest -q ${file}`;
  }
  return base;
}

/** 空的 verify 步失败时，找最近一个真的有文件可改的 feature 步。 */
function retryFeatureFor(
  run: RunState,
  step: PlanStep,
): { step: PlanStep; index: number } | undefined {
  if (step.kind !== "verify" || step.files.length > 0) return undefined;
  for (let index = run.cursor - 1; index >= 0; index -= 1) {
    const candidate = run.plan[index];
    if (candidate !== undefined && candidate.kind === "feature" && candidate.files.length > 0) {
      return { step: candidate, index };
    }
  }
  return undefined;
}

function routeFailure(
  run: RunState,
  code: FailureCode,
  limits: { maxAttemptsPerStep: number; maxReplans: number },
): NextAction {
  // 唯一失败入口：只有结构性失败才回 planner；测试/编译失败用尽 attempts 直接终止
  if (code === "INFO_INSUFFICIENT" || code === "NO_PROGRESS" || code === "CONTEXT_OVERFLOW") {
    return run.replans < limits.maxReplans ? "plan" : "failed";
  }
  if (code === "TOOL_DENIED" || code === "SCRIPT_FAILED") {
    return run.attempts < limits.maxAttemptsPerStep ? "code" : "failed";
  }
  return run.attempts < limits.maxAttemptsPerStep ? "code" : "failed";
}

function contractsOf(steps: readonly PlanStep[]): Array<{ name: string; definition: string; stepId: string }> {
  return steps.flatMap((step) =>
    (step.provides ?? []).map((contract) => ({ ...contract, stepId: step.id })),
  );
}

/** 判断失败是否全部来自本次新增的测试；测试名按“文件里是否出现这个名字”归类。 */
async function failuresOnlyInAddedTests(
  workPath: string,
  addedTests: readonly string[],
  existingTests: readonly string[],
  failures: readonly { test: string }[],
): Promise<boolean> {
  if (addedTests.length === 0 || failures.length === 0) return false;
  const readAll = async (paths: readonly string[]): Promise<string[]> => {
    const out: string[] = [];
    for (const path of paths) {
      try {
        out.push(await readFile(join(workPath, path), "utf8"));
      } catch {
        // 文件不存在/不可读时跳过
      }
    }
    return out;
  };
  const [addedContent, existingContent] = await Promise.all([
    readAll(addedTests),
    readAll(existingTests),
  ]);
  let hits = 0;
  for (const failure of failures) {
    const name = failure.test.split(/::|[.#]/).filter((part) => part !== "").at(-1) ?? failure.test;
    if (name.trim() === "" || /^failing tests:?$/iu.test(name)) continue;
    if (existingContent.some((content) => content.includes(name))) return false;
    if (addedContent.some((content) => content.includes(name))) hits += 1;
  }
  return hits > 0;
}

function pickSnapshot(snapshot: HashSnapshot, keys: readonly string[]): HashSnapshot {
  const out: HashSnapshot = {};
  for (const key of keys) {
    const value = snapshot[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function rememberCompleted(ctx: Context, step: PlanStep): void {  if (ctx.completedIds.has(step.id)) return;
  ctx.completedIds.add(step.id);
  ctx.completedSteps.push(step);
  ctx.completed.push(`${step.id}: ${step.title}`);
}

function failed(run: RunState, code: FailureCode): Partial<GraphState> {
  return {
    run: { ...run, status: "failed", terminatedReason: code },
    next: "failed",
  };
}
