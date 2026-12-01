/**
 * 模型调用重试（D65）
 *
 * 只按 HTTP 状态码识别瞬时错误（429 / 5xx），不做错误文本匹配。
 * 非瞬时错误立即抛出，避免把 401/400 也重试成额外成本。
 * 402（余额不足）不是代码错误：按预算耗尽处理，充值后可用 resume 续跑。
 */
import { BudgetExceededError } from "./budget.ts";

export interface RetryOptions {
  retries?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** 每次尝试（含重试）前调用；用于预算检查。 */
  beforeAttempt?: () => void;
}

export function transientStatus(error: unknown): number | undefined {
  const record = error as {
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown };
    cause?: unknown;
  };
  const direct =
    typeof record.status === "number"
      ? record.status
      : typeof record.statusCode === "number"
        ? record.statusCode
        : typeof record.response?.status === "number"
          ? record.response.status
          : undefined;
  if (direct !== undefined) return direct;
  if (record.cause !== undefined && record.cause !== error) {
    return transientStatus(record.cause);
  }
  return undefined;
}

export function isTransientStatus(status: number | undefined): boolean {
  return status === 429 || (status !== undefined && status >= 500 && status <= 599);
}

export async function withModelRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const retries = options.retries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let attempt = 0;
  for (;;) {
    options.beforeAttempt?.();
    try {
      return await fn();
    } catch (error) {
      const status = transientStatus(error);
      if (status === 402) {
        throw new BudgetExceededError("模型账户余额不足（HTTP 402）；充值后可用 resume 续跑");
      }
      if (attempt >= retries || !isTransientStatus(status)) throw error;
      attempt += 1;
      await sleep(baseDelayMs * 2 ** (attempt - 1));
    }
  }
}
