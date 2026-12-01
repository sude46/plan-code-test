/**
 * 三个角色的边界（docs/02-design.md §4、§9）
 *
 * 图只依赖这三个接口；真实模型适配器（LangChain）和数据脚本实现都挂在这里，
 * 所以单测不需要 API key。
 */
import type { CodeResult, DebugResult, Edit, FailureCode, Plan, PlanStep, VerifyResult } from "../protocol/schema.ts";
import type { Inventory } from "../context/inventory.ts";
import type { BootstrapTemplate } from "../context/template.ts";

export type RepoInventory = Inventory;

export interface PlannerInput {
  task: string;
  repoPath: string;
  inventory: RepoInventory;
  /** 已完成步骤（冻结，重规划时不得重排）。 */
  completed?: readonly string[];
  /** 重规划时的失败上下文。 */
  failure?: { code: string; diff?: string; summary?: string };
  /** 上一次计划超长时，提示 planner 压缩重排。 */
  compaction?: boolean;
  /** 本次允许的最大步数，避免 planner 按过期默认值规划。 */
  maxSteps?: number;
  /** 每次模型/工具调用前检查预算；超限抛 BudgetExceededError。 */
  budget?: () => string | undefined;
}

export interface Planner {
  plan(input: PlannerInput): Promise<Plan>;
}

export interface CoderInput {
  task: string;
  repoPath: string;
  step: PlanStep;
  constraints: string[];
  /** 1-based，当前 step 的第几次尝试。 */
  attempt: number;
  /** 同一文件在本次 run 的先前步骤里已写过 → 本轮应 append，且上下文不塞全文。 */
  isContinuation?: boolean;
  /** 仓库文件地图（相对路径，已截断），让 coder 知道能读什么。 */
  repoFiles?: readonly string[];
  /** bootstrap 专用：同目录已有测试，作为登录/Actor/清理的模板。 */
  bootstrapTemplate?: BootstrapTemplate;
  /** Repo Intelligence：migration DDL 摘要 + 测试配置，写 SQL 前直接可见。 */
  schemaIndex?: string;
  /** 数据/工件画像：HTML/JSONL/CSV/JSON 的结构，写解析前直接可见。 */
  dataIndex?: string;
  /** 本次 run 已读文件的笔记：不要重复读整文件。 */
  repoNotes?: string;
  /** run 级读取次数，用于重复读抑制。 */
  readCounts?: Map<string, number>;
  /** tool-loop 动作接口；旧 coder 可忽略。 */
  coderTools?: CoderTools;
  /** run 级只读缓存，跨 step 复用；apply_edit 后 runtime 会失效对应路径。 */
  readCache?: Map<string, string>;
  /** 每次模型/工具调用前检查预算；超限抛 BudgetExceededError。 */
  budget?: () => string | undefined;
  previousFailure?: {
    code: FailureCode;
    detail?: VerifyResult;
    /** 上一次尝试的 unified diff（§1.3）。 */
    diff?: string;
  };
  /** debugger 的失败定位：优先检查这些文件。 */
  diagnosis?: string;
  /** 跨文件契约账本：实现时保持同名/同签名。 */
  contracts?: readonly { name: string; definition: string; stepId: string }[];
}

export interface Coder {
  code(input: CoderInput): Promise<CodeResult>;
  /** 有界自检循环：observation 是上一轮窄检查的输出。 */
  session?(input: CoderInput): CoderSession;
}

/** coder 在探索后申请扩大本步写权限（只能从 inventory 里选，≤3）。 */
export interface AuthorizeRequest {
  paths: string[];
  reason: string;
}

/** 自检循环的单轮结果（G1）：写一批 edits，然后由 harness 跑窄检查。 */
export interface CoderTurn {
  edits: CodeResult["edits"];
  done: boolean;
  needMoreInfo?: string;
  /** 发现 planner 的文件猜错了：申请加入本步授权。 */
  authorize?: AuthorizeRequest;
}

/** tool-loop coder 的动作接口：由 runtime 提供，保留 guard / tracking / authorize。 */
export interface CoderTools {
  applyEdit(edit: Edit): Promise<void>;
  runCheck(): Promise<VerifyResult>;
  authorize(paths: readonly string[]): Promise<{ accepted: string[]; rejected: string[] }>;
  /** 工具调用审计；旧 coder 可忽略。 */
  trace?(name: string, data: Record<string, unknown>): Promise<void>;
}

export interface CoderSession {
  /** observation 是上一轮窄检查的 stdout 摘要；首轮为 undefined。 */
  next(input: CoderInput, observation?: string): Promise<CoderTurn>;
}

export interface TesterInput {
  repoPath: string;
  command: string;
  /** 只允许配置里的 verify 命令（§4）。 */
  allowedCommands: readonly string[];
  timeoutMs: number;
}

export interface Tester {
  verify(input: TesterInput): Promise<VerifyResult>;
}

/** 失败定位器：读失败输出 + 变更文件，指出最可能该改的文件。 */
export interface DebugInput {
  task: string;
  repoPath: string;
  step: PlanStep;
  failure: {
    code: FailureCode;
    message?: string;
    failures?: VerifyResult["failures"];
    output?: string;
  };
  /** 前序步骤已写过的文件（含本次 run 新建）。 */
  changedFiles: readonly string[];
  currentFiles: readonly string[];
  repoFiles: readonly string[];
  budget?: () => string | undefined;
}

export interface Debugger {
  diagnose(input: DebugInput): Promise<DebugResult>;
}

/** 测试审查：检查 bootstrap 测试是否断言了任务没要求的行为。 */
export interface TestReviewInput {
  task: string;
  repoPath: string;
  step: PlanStep;
  testFiles: ReadonlyArray<{ path: string; content: string }>;
  budget?: () => string | undefined;
}

export interface Reviewer {
  review(input: TestReviewInput): Promise<import("../protocol/schema.ts").TestReviewResult>;
}
