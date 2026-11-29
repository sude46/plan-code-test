/**
 * DeepSeek 官方定价（CNY / 百万 tokens），来源：
 * https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
 * 高峰：北京时间周一至周五 9:00-12:00、14:00-18:00；其余为空闲价（半价）。
 */
export interface ModelPrice {
  inputHit: number;
  inputMiss: number;
  output: number;
}

export const PRICING: Record<string, { peak: ModelPrice; idle: ModelPrice }> = {
  "deepseek-flash": {
    peak: { inputHit: 0.04, inputMiss: 2, output: 8 },
    idle: { inputHit: 0.02, inputMiss: 1, output: 4 },
  },
  "deepseek-v4-pro": {
    peak: { inputHit: 0.3, inputMiss: 9, output: 27 },
    idle: { inputHit: 0.15, inputMiss: 4.5, output: 13.5 },
  },
};

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** 缓存命中的输入 token（缺省 0）。 */
  cachedInputTokens?: number;
}

export function isPeak(date: Date): boolean {
  const beijing = new Date(date.getTime() + 8 * 3600_000);
  const day = beijing.getUTCDay();
  const hour = beijing.getUTCHours();
  if (day === 0 || day === 6) return false;
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18);
}

/** 按 byModel 汇总一次 run 的费用；未知模型跳过（不猜）。 */
export function usageCostCNY(
  usage: { byModel: Record<string, { inputTokens: number; outputTokens: number }> },
  date: Date = new Date(),
): number {
  let total = 0;
  for (const [model, item] of Object.entries(usage.byModel)) {
    const value = costCNY(model, item, date);
    if (value !== undefined) total += value;
  }
  return total;
}

/** 未登记的模型返回 undefined，不猜价格。 */
export function costCNY(
  model: string,
  usage: TokenUsage,
  date: Date = new Date(),
): number | undefined {
  const table = PRICING[model];
  if (table === undefined) return undefined;
  const price = isPeak(date) ? table.peak : table.idle;
  const cached = usage.cachedInputTokens ?? 0;
  const miss = Math.max(0, usage.inputTokens - cached);
  return (
    (cached * price.inputHit + miss * price.inputMiss + usage.outputTokens * price.output) /
    1_000_000
  );
}
