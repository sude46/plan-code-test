/**
 * run 检查点（D93）
 *
 * 长任务撞预算后，把“继续执行所需的最小状态”写进 runs/<runId>/checkpoint.json：
 * 计划、游标、计数器、测试哈希、累计用量。工作副本本身留在 runs/<runId>/work，
 * 续跑时不重新 clone、不重跑已完成步骤。
 *
 * 只写 runs/ 目录内；模型输出、工具缓存、readCache 都不落盘。
 */
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import {
  failureCodeSchema,
  planStepSchema,
} from "../protocol/schema.ts";
import type { UsageSnapshot } from "../roles/usage.ts";

const usageSchema = z.strictObject({
  calls: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  byModel: z.record(
    z.string(),
    z.strictObject({
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
    }),
  ),
});

const setupSchema = z.strictObject({
  from: z.string().min(1),
  to: z.string().min(1),
});

export const checkpointSchema = z.strictObject({
  version: z.literal(1),
  runId: z.string().min(1),
  task: z.string().min(1),
  /** 原始仓库路径（isolated 模式下是 eval 的 source）。 */
  repoPath: z.string().min(1),
  workPath: z.string().min(1),
  mode: z.enum(["isolated", "branch"]),
  branch: z.string().optional(),
  baselineSha: z.string().min(1),
  h0: z.record(z.string(), z.string()),
  h1: z.record(z.string(), z.string()),
  plan: z.array(planStepSchema),
  cursor: z.number().int().nonnegative(),
  attempts: z.number().int().nonnegative(),
  replans: z.number().int().nonnegative(),
  /** 兼容旧字段：maxSteps 现在只按 cursor 判断，不再使用它做限制。 */
  stepsRun: z.number().int().nonnegative(),
  denials: z.number().int().nonnegative(),
  completedSteps: z.array(planStepSchema),
  completed: z.array(z.string()),
  constraints: z.array(z.string()),
  lastGoodSha: z.string().min(1),
  verifyCommand: z.string().min(1),
  verifyTimeoutMs: z.number().int().positive(),
  selfCheckCommand: z.string().min(1).optional(),
  selfCheckTimeoutMs: z.number().int().positive().optional(),
  setup: z.array(setupSchema),
  status: z.enum(["running", "failed", "done"]),
  terminatedReason: failureCodeSchema.nullable(),
  usageTotal: usageSchema,
  costCNYTotal: z.number().nonnegative(),
  updatedAt: z.string().min(1),
});

export type Checkpoint = z.infer<typeof checkpointSchema>;

export type CheckpointErrorCode =
  | "CHECKPOINT_NOT_FOUND"
  | "CHECKPOINT_INVALID"
  | "CHECKPOINT_DONE";

export class CheckpointError extends Error {
  override readonly name = "CheckpointError";
  readonly code: CheckpointErrorCode;

  constructor(code: CheckpointErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export function checkpointPath(runDir: string): string {
  return join(runDir, "checkpoint.json");
}

export async function writeCheckpoint(runDir: string, checkpoint: Checkpoint): Promise<void> {
  const path = checkpointPath(runDir);
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(checkpoint, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

export async function readCheckpoint(runDir: string): Promise<Checkpoint> {
  let raw: string;
  try {
    raw = await readFile(checkpointPath(runDir), "utf8");
  } catch {
    throw new CheckpointError(
      "CHECKPOINT_NOT_FOUND",
      `找不到 checkpoint：${checkpointPath(runDir)}（只有正常结束/预算终止的 run 才会写）`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CheckpointError(
      "CHECKPOINT_INVALID",
      `checkpoint 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const result = checkpointSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new CheckpointError("CHECKPOINT_INVALID", `checkpoint 不符合格式：${issues.join("; ")}`);
  }
  return result.data;
}

export function emptyUsage(): UsageSnapshot {
  return { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, byModel: {} };
}

/** 续跑只允许“失败/中断”的 run。 */
export function assertResumable(checkpoint: Checkpoint): void {
  if (checkpoint.status === "done") {
    throw new CheckpointError(
      "CHECKPOINT_DONE",
      `run ${checkpoint.runId} 已经完成，拒绝续跑`,
    );
  }
  if (checkpoint.plan.length === 0) {
    throw new CheckpointError(
      "CHECKPOINT_INVALID",
      `run ${checkpoint.runId} 还没有计划，无法续跑；请重新发起 run`,
    );
  }
}
