/**
 * 运行状态（docs/02-design.md §3.1、§3.3）
 *
 * 三个计数器 attempts / replans / steps 只增不减，各有限值 → 状态空间有限 → 不会死循环。
 */
import type { FailureCode, PlanStep, VerifyResult } from "../protocol/schema.ts";

export type RunStatus = "planning" | "coding" | "testing" | "done" | "failed";

export interface Failure {
  code: FailureCode;
  detail?: VerifyResult;
  /** needMoreInfo 等模型给出的原因。 */
  message?: string;
}

export interface RunState {
  runId: string;
  task: string;
  repoPath: string;
  plan: PlanStep[];
  /** 当前步骤下标。 */
  cursor: number;
  /** 当前步骤的尝试次数。 */
  attempts: number;
  /** 全局重规划次数（默认上限 1，可配置）。 */
  replans: number;
  lastFailure?: Failure;
  status: RunStatus;
  terminatedReason?: FailureCode;
}

export interface InitialRunStateArgs {
  runId: string;
  task: string;
  repoPath: string;
  plan?: PlanStep[];
}

export function initialRunState(args: InitialRunStateArgs): RunState {
  return {
    runId: args.runId,
    task: args.task,
    repoPath: args.repoPath,
    plan: args.plan ?? [],
    cursor: 0,
    attempts: 0,
    replans: 0,
    status: "planning",
  };
}

export function bumpAttempt(state: RunState): RunState {
  return { ...state, attempts: state.attempts + 1 };
}

export function bumpReplan(state: RunState): RunState {
  return { ...state, replans: state.replans + 1 };
}

/** 重规划后回到 planning；replans 只由 bumpReplan 增加，这里不动。 */
export function restartWithPlan(state: RunState, plan: PlanStep[]): RunState {
  return { ...state, plan, cursor: 0, attempts: 0, status: "planning", lastFailure: undefined };
}

export function startStep(state: RunState, cursor: number): RunState {
  return { ...state, cursor, status: "coding" };
}

export function finishRun(state: RunState, status: "done" | "failed", reason?: FailureCode): RunState {
  return { ...state, status, terminatedReason: reason };
}
