/**
 * 上下文预算与裁剪（docs/02-design.md §1.1、§1.4、§1.6）
 *
 * - 预算判断只允许调 countTokens，不许各处手算
 * - 裁剪按优先级：任务描述 > 失败片段 > 目标文件 > 文件树 > 相邻文件
 * - 每次裁剪必须产出 context_trimmed 事件（beforeTokens / afterTokens / dropped）
 * - 任务描述永不裁剪；单独就超预算 → CONTEXT_OVERFLOW
 */

/** §1.1 总预算 32k = 12k + 14k + 4k + 2k */
export const BUDGETS = {
  planner: 12_000,
  coder: 14_000,
  tester: 4_000,
  system: 2_000,
} as const;

export type BudgetRole = keyof typeof BUDGETS;

export const CONTEXT_KINDS = [
  "task",
  "failure",
  "targetFile",
  "fileTree",
  "adjacent",
] as const;

export type ContextKind = (typeof CONTEXT_KINDS)[number];

/** 数值越小优先级越高。 */
const PRIORITY: Record<ContextKind, number> = {
  task: 0,
  failure: 1,
  targetFile: 2,
  fileTree: 3,
  adjacent: 4,
};

/**
 * 可截断的素材：截一半仍然有用（失败片段、目标文件）。
 * 文件树和相邻文件是“定位用”的整体，截断反而误导，所以整块丢弃。
 */
const TRUNCATABLE: ReadonlySet<ContextKind> = new Set<ContextKind>(["failure", "targetFile"]);

export interface ContextPart {
  id: string;
  kind: ContextKind;
  text: string;
}

export interface FitResult {
  kept: ContextPart[];
  dropped: ContextPart[];
  beforeTokens: number;
  afterTokens: number;
  trimmed: boolean;
}

export class ContextOverflowError extends Error {
  override readonly name = "ContextOverflowError";
  readonly code = "CONTEXT_OVERFLOW" as const;

  constructor(message: string) {
    super(message);
  }
}

/** §1.6：统一估算函数，中文偏保守。 */
export function countTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}

export function fitContext(parts: readonly ContextPart[], budget: number): FitResult {
  const beforeTokens = parts.reduce((sum, part) => sum + countTokens(part.text), 0);
  const ordered = [...parts].sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind]);

  const kept: ContextPart[] = [];
  const dropped: ContextPart[] = [];
  let used = 0;
  let stopped = false;

  for (const part of ordered) {
    if (stopped) {
      dropped.push(part);
      continue;
    }

    const cost = countTokens(part.text);
    const remaining = budget - used;

    if (cost <= remaining) {
      kept.push(part);
      used += cost;
      continue;
    }

    if (part.kind === "task") {
      throw new ContextOverflowError(
        `任务描述单独占用 ${cost} token，超过预算 ${budget}（不可裁剪）`,
      );
    }

    if (TRUNCATABLE.has(part.kind) && remaining > 0) {
      const truncatedText = part.text.slice(0, Math.floor(remaining * 3.5));
      const truncated: ContextPart = { ...part, text: truncatedText };
      const truncatedCost = countTokens(truncatedText);
      kept.push(truncated);
      used += truncatedCost;
      continue;
    }

    dropped.push(part);
    stopped = true;
  }

  // §1.6：截断后再校验一次，不满足继续截（这里按字符数收紧到预算以内）。
  while (used > budget && kept.length > 0) {
    const last = kept.pop();
    if (last?.kind === "task") {
      throw new ContextOverflowError(`任务描述超出预算 ${budget}（不可裁剪）`);
    }
    if (last) dropped.unshift(last);
    used = kept.reduce((sum, part) => sum + countTokens(part.text), 0);
  }

  return {
    kept,
    dropped,
    beforeTokens,
    afterTokens: used,
    trimmed: dropped.length > 0 || used < beforeTokens,
  };
}

export interface TrimEvent {
  type: "context_trimmed";
  data: {
    role: BudgetRole;
    beforeTokens: number;
    afterTokens: number;
    dropped: string[];
  };
}

/** 没发生裁剪时返回 undefined（不写空事件）。 */
export function trimEvent(role: BudgetRole, result: FitResult): TrimEvent | undefined {
  if (!result.trimmed) return undefined;
  return {
    type: "context_trimmed",
    data: {
      role,
      beforeTokens: result.beforeTokens,
      afterTokens: result.afterTokens,
      dropped: result.dropped.map((part) => part.id),
    },
  };
}
