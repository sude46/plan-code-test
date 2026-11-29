/**
 * 条件边判定（docs/02-design.md §3.2、§7）
 *
 * 边不由模型“感觉”决定，由错误码决定。这里只放纯函数，方便单测覆盖全部分支。
 */
import type { FailureCode, VerifyResult } from "../protocol/schema.ts";
import type { RunState } from "../state/state.ts";

export interface FailurePolicy {
  route: "coder" | "planner" | "tester" | "harness";
  /** 是否消耗 attempts。 */
  countsAttempt: boolean;
  /** 该错误码允许的重试次数（§7 的预算列）。 */
  retryLimit: number;
  /** 是否计入 replans。 */
  countsReplan?: boolean;
  /** 命中即终止，不再重试。 */
  terminal?: boolean;
}

/** §7 的表格原样编码。改这里等于改设计，必须先确认。 */
export const FAILURE_POLICY = {
  TEST_FAILED: { route: "coder", countsAttempt: true, retryLimit: 2 },
  COMPILE_ERROR: { route: "coder", countsAttempt: true, retryLimit: 2 },
  SCHEMA_VIOLATION: { route: "coder", countsAttempt: true, retryLimit: 2 },
  INFO_INSUFFICIENT: { route: "planner", countsAttempt: false, retryLimit: 1, countsReplan: true },
  PATCH_CONFLICT: { route: "coder", countsAttempt: true, retryLimit: 2 },
  TOOL_DENIED: { route: "coder", countsAttempt: false, retryLimit: 1 },
  CONTEXT_OVERFLOW: { route: "planner", countsAttempt: false, retryLimit: 0, countsReplan: true },
  NO_PROGRESS: { route: "planner", countsAttempt: false, retryLimit: 0, countsReplan: true },
  FLAKY_TEST: { route: "tester", countsAttempt: false, retryLimit: 0 },
  INVALID_TEST: { route: "coder", countsAttempt: true, retryLimit: 2 },
  TEST_TAMPERED: { route: "harness", countsAttempt: false, retryLimit: 0, terminal: true },
  STRUCTURED_OUTPUT_UNSUPPORTED: {
    route: "harness",
    countsAttempt: false,
    retryLimit: 1,
    terminal: true,
  },
  SCRIPT_FAILED: { route: "harness", countsAttempt: true, retryLimit: 1 },
  OUTPUT_TOO_LARGE: { route: "planner", countsAttempt: false, retryLimit: 1, countsReplan: true },
  BUDGET_EXHAUSTED: { route: "harness", countsAttempt: false, retryLimit: 0, terminal: true },
} as const satisfies Record<FailureCode, FailurePolicy>;

export type Decision =
  | { next: "code"; cursor?: number; code?: FailureCode }
  | { next: "plan"; code?: FailureCode }
  | { next: "done" }
  | { next: "failed"; code: FailureCode };

export interface TransitionLimits {
  maxAttemptsPerStep: number;
  maxReplans: number;
}

/**
 * 验收失败归因：能解析出失败用例 → TEST_FAILED；否则视为编译/类型检查失败。
 * （“能解析出失败用例”由 tester 决定，这里只消费 VerifyResult。）
 */
export function classifyVerifyFailure(result: VerifyResult): FailureCode {
  return result.failures.length > 0 ? "TEST_FAILED" : "COMPILE_ERROR";
}

/** §3.2 的 test 节点出边。 */
export function decideAfterTest(state: RunState, limits: TransitionLimits): Decision {
  const failure = state.lastFailure;

  if (failure === undefined) {
    const nextCursor = state.cursor + 1;
    return nextCursor < state.plan.length ? { next: "code", cursor: nextCursor } : { next: "done" };
  }

  const policy: FailurePolicy = FAILURE_POLICY[failure.code];
  if (policy.terminal) {
    return { next: "failed", code: failure.code };
  }
  if (state.attempts < limits.maxAttemptsPerStep) {
    return { next: "code", code: failure.code };
  }
  if (state.replans < limits.maxReplans) {
    return { next: "plan", code: failure.code };
  }
  return { next: "failed", code: failure.code };
}
