/**
 * bootstrap 模板选择（C）。
 *
 * 只从目标仓库的 inventory 里找“同目录、已有测试文件”，不碰 evals / 隐藏断言。
 * 选择规则是通用的：目标测试名 token、任务关键词、以及登录/Actor/清理等
 * 测试脚手架信号；不硬编码任何具体测试类名。
 */
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import type { PlanStep } from "../protocol/schema.ts";
import { isTestFile } from "../tools/guard.ts";
import { extractKeywords } from "./relevance.ts";

const MAX_TEMPLATE_CHARS = 8000;

export interface BootstrapTemplate {
  path: string;
  content: string;
}

export interface BootstrapTemplateInput {
  repoPath: string;
  task: string;
  step: PlanStep;
  /** 目标仓库的 inventory 路径；隐藏测试不在其中。 */
  files: readonly string[];
}

export async function findBootstrapTemplate(
  input: BootstrapTemplateInput,
): Promise<BootstrapTemplate | undefined> {
  if (input.step.kind !== "bootstrap") return undefined;
  const target = input.step.files.find((file) => isTestFile(file));
  if (target === undefined) return undefined;

  const directory = dirname(target);
  const candidates = input.files.filter(
    (file) => file !== target && isTestFile(file) && dirname(file) === directory,
  );
  if (candidates.length === 0) return undefined;

  const targetTokens = tokensOf(basename(target));
  const taskKeywords = extractKeywords(input.task);
  const scored: Array<{ path: string; content: string; score: number }> = [];

  for (const path of candidates) {
    let content: string;
    try {
      content = await readFile(join(input.repoPath, path), "utf8");
    } catch {
      continue;
    }
    const lowerPath = path.toLowerCase();
    const lowerContent = content.toLowerCase();
    let score = 0;
    for (const token of targetTokens) {
      // 目标测试名与候选测试名的 token 重合是最强信号。
      if (lowerPath.includes(token)) score += 10;
    }
    for (const keyword of taskKeywords) {
      if (lowerPath.includes(keyword)) score += 1;
      if (lowerContent.includes(keyword)) score += 0.25;
    }
    // 通用的测试脚手架信号：这些内容对写集成测试最有用。
    if (/@BeforeEach|@BeforeAll|setup|setUp/i.test(content)) score += 2;
    if (/\blogin\b/i.test(content)) score += 1;
    if (/\bActor\b/.test(content)) score += 1;
    if (/\bDELETE\s+FROM\b/i.test(content) || /cleanup|tearDown/i.test(content)) score += 1;

    scored.push({ path, content, score });
  }

  scored.sort(
    (left, right) => right.score - left.score || left.path.localeCompare(right.path),
  );
  const best = scored[0];
  if (best === undefined) return undefined;
  return { path: best.path, content: best.content.slice(0, MAX_TEMPLATE_CHARS) };
}

function tokensOf(name: string): string[] {
  return name
    .replace(/\.[^.]+$/u, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/u)
    .map((token) => token.toLowerCase())
    .filter(
      (token) =>
        token.length >= 3 &&
        token !== "test" &&
        token !== "tests" &&
        token !== "integration",
    );
}
