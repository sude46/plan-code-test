/**
 * 文件相关性排序（A）：planner 和 coder 共用同一份列表。
 *
 * 只做通用规则，不硬编码任何任务领域词：
 * - 任务描述里的英文/数字词与中文 2–4 字片段作为关键词；
 * - 路径/符号命中权重高于正文；
 * - 相关文件的同包生产代码、references 调用方、引用它的测试一起靠前；
 * - 没有关键词命中时，测试文件优先。
 */
import { readFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

import type { Inventory, InventoryFile } from "./inventory.ts";
import { isTestFile } from "../tools/guard.ts";

const CJK_RUN = /[\u3400-\u9fff]+/gu;
const LATIN_WORD = /[a-z0-9][a-z0-9_$.-]*/g;
const MAX_CONTENT_CHARS = 200_000;
const MAX_SEEDS = 8;
const SOURCE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".java", ".kt", ".kts",
  ".py", ".go", ".rs", ".cs", ".rb", ".php", ".c", ".h", ".cc", ".cpp",
  ".hpp", ".swift", ".scala",
]);
const CONFIG_EXTENSIONS = new Set([".json", ".yml", ".yaml", ".toml", ".xml", ".gradle"]);
const DOC_EXTENSIONS = new Set([".md", ".txt", ".rst", ".adoc"]);

/** 任务描述 → 关键词。中文用 2–4 字 n-gram，英文/数字按词切。 */
export function extractKeywords(task: string): string[] {
  const terms = new Set<string>();
  for (const match of task.toLowerCase().matchAll(LATIN_WORD)) {
    const term = match[0].replace(/[.-]+$/u, "");
    if (term.length >= 2 && !/^[0-9]+$/u.test(term)) terms.add(term);
  }
  for (const run of task.match(CJK_RUN) ?? []) {
    if (run.length <= 4) terms.add(run);
    for (let size = 2; size <= Math.min(4, run.length); size += 1) {
      for (let index = 0; index + size <= run.length; index += 1) {
        terms.add(run.slice(index, index + size));
      }
    }
  }
  return [...terms];
}

/** 纯排序；contents 是可选的文件正文索引（键为仓库相对路径）。 */
export function rankInventory(
  inventory: Inventory,
  task: string,
  contents: ReadonlyMap<string, string> = new Map(),
): Inventory {
  const keywords = extractKeywords(task);
  if (inventory.files.length <= 1 || keywords.length === 0) {
    return ordered(inventory, new Map());
  }

  const haystacks = inventory.files.map((file) => {
    const content = contents.get(file.path) ?? "";
    return `${file.path}\n${file.symbols.join("\n")}\n${content}`.toLowerCase();
  });
  const documentFrequency = new Map<string, number>();
  for (const haystack of haystacks) {
    for (const keyword of keywords) {
      if (haystack.includes(keyword)) {
        documentFrequency.set(keyword, (documentFrequency.get(keyword) ?? 0) + 1);
      }
    }
  }

  const scores = new Map<string, number>();
  const indexByPath = new Map<string, number>();
  inventory.files.forEach((file, index) => {
    const haystack = haystacks[index] ?? "";
    const path = file.path.toLowerCase();
    const symbols = file.symbols.join("\n").toLowerCase();
    let score = 0;
    for (const keyword of keywords) {
      const frequency = documentFrequency.get(keyword) ?? 0;
      if (frequency === 0) continue;
      const weight = Math.log(1 + (inventory.files.length + 1) / (frequency + 1));
      if (path.includes(keyword)) score += weight * 4;
      else if (symbols.includes(keyword)) score += weight * 3;
      if (haystack.includes(keyword)) score += weight;
    }
    scores.set(file.path, score * fileWeight(file.path));
    indexByPath.set(file.path, index);
  });

  // 用得分最高的文件作为种子，把同包生产代码、调用方、引用它的测试拉上来。
  const seeds = [...scores.entries()]
    .filter(([, score]) => score > 0)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, MAX_SEEDS);

  for (const [seedPath, seedScore] of seeds) {
    const seed = inventory.files[indexByPath.get(seedPath) ?? -1];
    if (seed === undefined) continue;
    const packageDir = dirname(seed.path);
    for (const file of inventory.files) {
      if (file.path === seed.path) continue;
      let boost = 0;
      if (dirname(file.path) === packageDir) boost += seedScore * 0.5;
      if (seed.references.includes(file.path)) boost += seedScore * 0.4;
      if (isTestFile(file.path) && mentions(contents.get(file.path) ?? "", seed)) {
        boost += seedScore * 0.6;
      }
      // 反向依赖：测试/调用方在正文里提到某个类，这个类也要靠前。
      if (mentions(contents.get(seed.path) ?? "", file)) boost += seedScore * 0.35;
      if (boost > 0) {
        scores.set(file.path, (scores.get(file.path) ?? 0) + boost * fileWeight(file.path));
      }
    }
  }

  return ordered(inventory, scores);
}

/** 异步版本：读文件正文后排序；读不到的文件仍按路径/符号参与。 */
export async function rankInventoryFromRepo(
  repoPath: string,
  inventory: Inventory,
  task: string,
): Promise<Inventory> {
  const contents = new Map<string, string>();
  for (const file of inventory.files) {
    if (file.lines === 0) continue;
    try {
      const text = await readFile(join(repoPath, file.path), "utf8");
      contents.set(file.path, text.slice(0, MAX_CONTENT_CHARS));
    } catch {
      // 读不到不影响排序，路径/符号仍可用。
    }
  }
  return rankInventory(inventory, task, contents);
}

function ordered(inventory: Inventory, scores: ReadonlyMap<string, number>): Inventory {
  const files = [...inventory.files].sort((left, right) => {
    const byScore = (scores.get(right.path) ?? 0) - (scores.get(left.path) ?? 0);
    if (byScore !== 0) return byScore;
    const byTest = Number(isTestFile(right.path)) - Number(isTestFile(left.path));
    if (byTest !== 0) return byTest;
    return left.path.localeCompare(right.path);
  });
  return {
    ...inventory,
    files,
    testFiles: files.filter((file) => isTestFile(file.path)).map((file) => file.path),
  };
}

function mentions(content: string, seed: InventoryFile): boolean {
  const lower = content.toLowerCase();
  const stem = basename(seed.path).replace(/\.[^.]+$/u, "").toLowerCase();
  if (stem.length >= 3 && lower.includes(stem)) return true;
  return seed.symbols.some((symbol) => symbol.length >= 3 && lower.includes(symbol.toLowerCase()));
}

/** 源码/测试优先；文档和隐藏目录降权，避免中文关键词把 README 顶上来。 */
function fileWeight(path: string): number {
  const lower = path.toLowerCase();
  const segments = lower.split("/");
  if (segments.some((segment) => segment.startsWith("."))) return 0.02;
  if (isTestFile(path)) return 1;
  const extension = extname(lower);
  if (SOURCE_EXTENSIONS.has(extension)) return 1;
  if (CONFIG_EXTENSIONS.has(extension)) return 0.2;
  if (DOC_EXTENSIONS.has(extension)) return 0.03;
  return 0.1;
}
