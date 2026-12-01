/**
 * 结构化交接协议（docs/02-design.md §2、§7）
 *
 * 规则：全部用 strict 解析，出现未知字段直接报错；失败分类只用枚举错误码。
 */
import { z } from "zod";

/** §7 的失败错误码。决定状态机边的走向与 terminated_reason。 */
export const FAILURE_CODES = [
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
] as const;

export const failureCodeSchema = z.enum(FAILURE_CODES);

export type FailureCode = z.infer<typeof failureCodeSchema>;

/** §7：只记录、不改变控制流的告警码。启动期错误不是枚举。 */
export const WARNING_CODES = [
  "MODEL_DOWNGRADED",
  "SELFCHECK_UNSUPPORTED",
  "NETWORK_ISOLATION_UNAVAILABLE",
] as const;

export const warningCodeSchema = z.enum(WARNING_CODES);

export type WarningCode = z.infer<typeof warningCodeSchema>;

/** §2.2：planner 的三种步骤类型。 */
export const STEP_KINDS = ["bootstrap", "feature", "verify", "generate"] as const;

export const stepKindSchema = z.enum(STEP_KINDS);

export type StepKind = z.infer<typeof stepKindSchema>;

/** §1.2 / §4：每个 step 最多写 3 个文件，超出即应被 planner 拆分。 */
export const MAX_FILES_PER_STEP = 3;

/** 跨文件契约：name 在整份计划里唯一，definition 是签名/路由/表列/事件。 */
export const contractSchema = z.strictObject({
  name: z.string().min(1, "契约名不能为空"),
  definition: z.string().min(1, "契约定义不能为空"),
});

export type Contract = z.infer<typeof contractSchema>;

export const planStepSchema = z.strictObject({
  id: z.string().min(1, "step id 不能为空"),
  kind: stepKindSchema,
  title: z.string().min(1, "title 不能为空"),
  files: z
    .array(z.string().min(1, "文件路径不能为空"))
    .max(MAX_FILES_PER_STEP, `单个 step 最多 ${MAX_FILES_PER_STEP} 个文件`),
  intent: z.string().min(1, "intent 不能为空"),
  /** 计划期预估新增行数；≤60 允许 ≤3 文件，>60 必须 ≤1 且拆步。 */
  estNewLines: z.number().int("estNewLines 必须是整数").nonnegative("estNewLines 不能为负"),
  /** 本步提供的跨文件契约：名字 + 定义（签名/路由/表列/事件）。 */
  provides: z.array(contractSchema).optional(),
  /** 本步消费的契约名；必须由同一步或更早的步骤提供。 */
  consumes: z.array(z.string().min(1)).optional(),
  verify: z.array(z.string().min(1, "verify 命令不能为空")).optional(),
  /** 仅 generate：argv 数组，不走 shell。 */
  command: z.array(z.string().min(1)).min(1, "command 不能为空数组").optional(),
  /** 仅 generate：允许变化的路径。 */
  outputs: z.array(z.string().min(1)).optional(),
  /** 仅 generate：默认 false；false 时必须断网。 */
  network: z.boolean().optional(),
  /** 仅 generate：默认 120s。 */
  timeoutMs: z.number().int().positive().optional(),
}).superRefine((step, ctx) => {
  if (step.kind === "generate") {
    if (step.command === undefined) {
      ctx.addIssue({ code: "custom", message: "generate 必须提供 command", path: ["command"] });
    }
    if (step.outputs === undefined || step.outputs.length === 0) {
      ctx.addIssue({ code: "custom", message: "generate 必须提供 outputs", path: ["outputs"] });
    }
    return;
  }
  if (
    step.command !== undefined ||
    step.outputs !== undefined ||
    step.network !== undefined ||
    step.timeoutMs !== undefined
  ) {
    ctx.addIssue({
      code: "custom",
      message: "只有 generate 步骤可以带 command/outputs/network/timeoutMs",
      path: ["command"],
    });
  }
});

export type PlanStep = z.infer<typeof planStepSchema>;

export const planSchema = z
  .strictObject({
    steps: z.array(planStepSchema).min(1, "计划至少要有一步"),
    constraints: z.array(z.string()),
    assumptions: z.array(z.string()),
  })
  .superRefine((plan, ctx) => {
    const seen = new Set<string>();
    plan.steps.forEach((step, index) => {
      if (seen.has(step.id)) {
        ctx.addIssue({
          code: "custom",
          message: `step id 重复：${step.id}`,
          path: ["steps", index, "id"],
        });
      }
      seen.add(step.id);
      const limit = step.estNewLines > 60 ? 1 : MAX_FILES_PER_STEP;
      if (step.files.length > limit) {
        ctx.addIssue({
          code: "custom",
          message: `estNewLines=${step.estNewLines} 时最多 ${limit} 个文件，请拆步`,
          path: ["steps", index, "files"],
        });
      }
    });
  });

export type Plan = z.infer<typeof planSchema>;

/**
 * §2：三种编辑操作。
 * - `replace` 依赖 oldText 的唯一匹配（§2.1），所以 oldText 必填；
 * - `create` / `delete` 不接受 oldText；
 * - 只有 `create` 可以携带 newText。
 */
export const editSchema = z
  .strictObject({
    path: z.string().min(1, "path 不能为空"),
    op: z.enum(["replace", "create", "delete", "append"]),
    oldText: z.string().optional(),
    newText: z.string().optional(),
    /** 按行替换（1-based，含首尾）；仅 replace 使用。 */
    lineStart: z.number().int().positive().optional(),
    lineEnd: z.number().int().positive().optional(),
    reason: z.string().min(1, "reason 不能为空"),
  })
  .superRefine((edit, ctx) => {
    if ((edit.lineStart === undefined) !== (edit.lineEnd === undefined)) {
      ctx.addIssue({ code: "custom", message: "lineStart 与 lineEnd 必须同时提供", path: ["lineEnd"] });
    }
    if (edit.lineStart !== undefined && edit.lineEnd !== undefined && edit.lineStart > edit.lineEnd) {
      ctx.addIssue({ code: "custom", message: "lineStart 不能大于 lineEnd", path: ["lineEnd"] });
    }
    if (
      (edit.lineStart !== undefined || edit.lineEnd !== undefined) &&
      edit.op !== "replace"
    ) {
      ctx.addIssue({ code: "custom", message: "只有 replace 支持按行替换", path: ["lineStart"] });
    }
    if (edit.op === "replace" && !edit.oldText && edit.lineStart === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "replace 必须提供非空 oldText",
        path: ["oldText"],
      });
    }
    if (edit.op !== "replace" && edit.oldText !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: `${edit.op} 不接受 oldText`,
        path: ["oldText"],
      });
    }
    if (edit.op === "append" && edit.newText === undefined) {
      ctx.addIssue({ code: "custom", message: "append 必须提供 newText", path: ["newText"] });
    }
    if (edit.op === "delete" && edit.newText !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: "delete 不接受 newText",
        path: ["newText"],
      });
    }
  });

export type Edit = z.infer<typeof editSchema>;

export const codeResultSchema = z.strictObject({
  edits: z.array(editSchema),
  /** 非空 → 回 planner 重新挑文件（§2 规则 4）。空串视为没填，禁止。 */
  needMoreInfo: z.string().min(1, "needMoreInfo 非空才允许出现").optional(),
  /** 发现 planner 猜错文件时，申请扩大本步授权（inventory 内，≤3）。 */
  authorize: z.array(z.string().min(1)).max(3, "一次最多申请 3 个文件").optional(),
});

/** planner 输出里出现这些字段 = 试图替人做信任/权限决定，必须在 strict 解析前拦截。 */
export const AGENT_FORBIDDEN_FIELDS = ["trustedRepo"] as const;

export function findAgentForbiddenFields(value: unknown): string[] {
  const found = new Set<string>();
  const scan = (node: unknown): void => {
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) scan(item);
      return;
    }
    for (const [key, child] of Object.entries(node)) {
      if ((AGENT_FORBIDDEN_FIELDS as readonly string[]).includes(key)) found.add(key);
      scan(child);
    }
  };
  scan(value);
  return [...found];
}

export type CodeResult = z.infer<typeof codeResultSchema>;

export const verifyFailureSchema = z.strictObject({
  test: z.string().min(1, "失败用例名不能为空"),
  message: z.string(),
});

export type VerifyFailure = z.infer<typeof verifyFailureSchema>;

export const verifyResultSchema = z.strictObject({
  command: z.string().min(1, "command 不能为空"),
  exitCode: z.number().int("exitCode 必须是整数"),
  passed: z.boolean(),
  failures: z.array(verifyFailureSchema),
  durationMs: z.number().int("durationMs 必须是整数").nonnegative("durationMs 不能为负"),
  /** 截断后的 stdout/stderr 摘要，供重试/重规划反馈。 */
  output: z.string().optional(),
});

export type VerifyResult = z.infer<typeof verifyResultSchema>;

/** debugger 输出：只给可疑文件 + 依据；不允许改测试文件。 */
export const debugResultSchema = z.strictObject({
  suspectFiles: z.array(z.string().min(1, "可疑文件路径不能为空")).max(5, "最多 5 个可疑文件"),
  reasoning: z.string().min(1, "reasoning 不能为空"),
});

export type DebugResult = z.infer<typeof debugResultSchema>;

/** 测试审查：只返回问题列表；空数组表示通过。 */
export const testReviewSchema = z.strictObject({
  issues: z.array(z.string().min(1, "问题描述不能为空")).max(5, "最多 5 条问题"),
  missingCoverage: z.array(z.string().min(1, "覆盖缺口不能为空")).max(5, "最多 5 条覆盖缺口"),
});

export type TestReviewResult = z.infer<typeof testReviewSchema>;
