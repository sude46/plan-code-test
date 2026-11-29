/** 模型调用与 token 记账（docs/02-design.md §6）；进程内累计，run 结束时读取。 */
export interface UsageSnapshot {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

let state: UsageSnapshot = { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };

export function resetUsage(): void {
  state = { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

export function recordUsage(message: unknown): void {
  state.calls += 1;
  const usage = (message as { usage_metadata?: Record<string, unknown> } | null)?.usage_metadata;
  if (usage === undefined) return;
  state.inputTokens += number(usage.input_tokens);
  state.outputTokens += number(usage.output_tokens);
  state.totalTokens += number(usage.total_tokens) || number(usage.input_tokens) + number(usage.output_tokens);
}

export function usageSnapshot(): UsageSnapshot {
  return { ...state };
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
