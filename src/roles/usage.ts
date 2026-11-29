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

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
