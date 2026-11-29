/** 批准 coder 的扩权请求：只能从 inventory 里选，≤3，不能是测试文件。 */
import { isTestFile, normalizeRelative } from "../tools/guard.ts";

export interface AuthorizeDecision {
  accepted: string[];
  rejected: string[];
}

export function approveAuthorize(
  requested: readonly string[],
  inventory: readonly string[],
  current: readonly string[],
): AuthorizeDecision {
  const available = new Set(inventory);
  const accepted: string[] = [];
  const rejected: string[] = [];

  for (const raw of requested) {
    const path = normalizeRelative(raw);
    const valid =
      path !== undefined &&
      available.has(path) &&
      !isTestFile(path) &&
      !current.includes(path) &&
      !accepted.includes(path);
    if (valid && accepted.length < 3) {
      accepted.push(path);
    } else {
      rejected.push(raw);
    }
  }
  return { accepted, rejected };
}
