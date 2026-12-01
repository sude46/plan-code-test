/** 模型调用与 token 记账（docs/02-design.md §6）；进程内累计，run 结束时读取。 */
export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface UsageSnapshot {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  byModel: Record<string, ModelUsage>;
}

function empty(): UsageSnapshot {
  return { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, byModel: {} };
}

let state: UsageSnapshot = empty();

export function resetUsage(): void {
  state = empty();
}

export function recordUsage(message: unknown, model: string): void {
  state.calls += 1;
  const usage = (message as { usage_metadata?: Record<string, unknown> } | null)?.usage_metadata;
  if (usage === undefined) return;
  const input = number(usage.input_tokens);
  const output = number(usage.output_tokens);
  state.inputTokens += input;
  state.outputTokens += output;
  state.totalTokens += number(usage.total_tokens) || input + output;
  const current = state.byModel[model] ?? { inputTokens: 0, outputTokens: 0 };
  state.byModel[model] = { inputTokens: current.inputTokens + input, outputTokens: current.outputTokens + output };
}

export function usageSnapshot(): UsageSnapshot {
  return { ...state, byModel: { ...state.byModel } };
}

/** 合并两次调用的用量：续跑时把上一段 run 的累计用量带回来。 */
export function mergeUsage(left: UsageSnapshot, right: UsageSnapshot): UsageSnapshot {
  const byModel: Record<string, ModelUsage> = { ...left.byModel };
  for (const [model, item] of Object.entries(right.byModel)) {
    const current = byModel[model] ?? { inputTokens: 0, outputTokens: 0 };
    byModel[model] = {
      inputTokens: current.inputTokens + item.inputTokens,
      outputTokens: current.outputTokens + item.outputTokens,
    };
  }
  return {
    calls: left.calls + right.calls,
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    byModel,
  };
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
