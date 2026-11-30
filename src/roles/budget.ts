/**
 * run 预算检查（D65）
 *
 * 只在 step 入口查预算不够：一次 tool loop 可能连续调用模型/工具，
 * 等回到入口时已经超支。这里提供可传入 role 的检查函数和统一异常。
 */
export interface BudgetState {
  calls: number;
  costCNY: number;
  elapsedMs: number;
}

export interface BudgetLimits {
  maxModelCalls: number;
  maxCostPerRun: number;
  timeoutMs: number;
}

export type BudgetCheck = () => string | undefined;

export function budgetReason(
  state: BudgetState,
  limits: BudgetLimits,
): string | undefined {
  if (state.calls >= limits.maxModelCalls) {
    return `模型调用 ${state.calls}/${limits.maxModelCalls}`;
  }
  if (state.costCNY >= limits.maxCostPerRun) {
    return `成本 ${state.costCNY.toFixed(4)}/${limits.maxCostPerRun} 元`;
  }
  if (state.elapsedMs > limits.timeoutMs) {
    return `耗时 ${Math.round(state.elapsedMs / 1000)}s/${Math.round(limits.timeoutMs / 1000)}s`;
  }
  return undefined;
}

/** 软闸：只提醒，不阻止当前步；默认到 80% 触发。 */
export function budgetSoftReason(
  state: BudgetState,
  limits: BudgetLimits,
  ratio = 0.8,
): string | undefined {
  if (state.calls >= limits.maxModelCalls * ratio) {
    return `模型调用 ${state.calls}/${limits.maxModelCalls}（≥${Math.round(ratio * 100)}%）`;
  }
  if (state.costCNY >= limits.maxCostPerRun * ratio) {
    return `成本 ${state.costCNY.toFixed(4)}/${limits.maxCostPerRun} 元（≥${Math.round(ratio * 100)}%）`;
  }
  if (state.elapsedMs >= limits.timeoutMs * ratio) {
    return `耗时 ${Math.round(state.elapsedMs / 1000)}s/${Math.round(limits.timeoutMs / 1000)}s（≥${Math.round(ratio * 100)}%）`;
  }
  return undefined;
}

export class BudgetExceededError extends Error {
  readonly code = "BUDGET_EXHAUSTED";
  readonly reason: string;

  constructor(reason: string) {
    super(`预算耗尽：${reason}`);
    this.name = "BudgetExceededError";
    this.reason = reason;
  }
}

/** 在每次模型调用/工具轮之前调用；超限就停，不再继续烧。 */
export function assertBudget(check?: BudgetCheck): void {
  const reason = check?.();
  if (reason !== undefined && reason !== "") {
    throw new BudgetExceededError(reason);
  }
}
