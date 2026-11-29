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
  "BUDGET_EXHAUSTED",
] as const;

export const failureCodeSchema = z.enum(FAILURE_CODES);

export type FailureCode = z.infer<typeof failureCodeSchema>;

/** §7：只记录、不改变控制流的告警码。启动期错误不是枚举。 */
export const WARNING_CODES = ["MODEL_DOWNGRADED", "SELFCHECK_UNSUPPORTED"] as const;

export const warningCodeSchema = z.enum(WARNING_CODES);

export type WarningCode = z.infer<typeof warningCodeSchema>;

/** §2.2：planner 的三种步骤类型。 */
export const STEP_KINDS = ["bootstrap", "feature", "verify"] as const;

export const stepKindSchema = z.enum(STEP_KINDS);

export type StepKind = z.infer<typeof stepKindSchema>;

/** §1.2 / §4：每个 step 最多写 3 个文件，超出即应被 planner 拆分。 */
export const MAX_FILES_PER_STEP = 3;

export const planStepSchema = z.strictObject({
  id: z.string().min(1, "step id 不能为空"),
  kind: stepKindSchema,
  title: z.string().min(1, "title 不能为空"),
  files: z
    .array(z.string().min(1, "文件路径不能为空"))
    .max(MAX_FILES_PER_STEP, `单个 step 最多 ${MAX_FILES_PER_STEP} 个文件`),
  intent: z.string().min(1, "intent 不能为空"),
  verify: z.array(z.string().min(1, "verify 命令不能为空")).optional(),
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
    op: z.enum(["replace", "create", "delete"]),
    oldText: z.string().optional(),
    newText: z.string().optional(),
    reason: z.string().min(1, "reason 不能为空"),
  })
  .superRefine((edit, ctx) => {
    if (edit.op === "replace" && !edit.oldText) {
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
});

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
});

export type VerifyResult = z.infer<typeof verifyResultSchema>;
