/**
 * planner 的预组装 inventory（docs/02-design.md §9.3，决策见 03-decisions.md D5）
 *
 * planner 没有工具，所有“现状”都必须在这里：文件清单、行数、符号、
 * 构建配置关键段、测试清单、可用的 verify 候选。
 */
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { isTestFile } from "../tools/guard.ts";

export interface InventoryFile {
  path: string;
  /** 未扫描的文件为 0（见 D5 的扫描上限）。 */
  lines: number;
  symbols: string[];
}

export interface BuildConfig {
  path: string;
  /** 截断后的关键段（≤200 行）。 */
  excerpt: string;
}

export interface Inventory {
  files: InventoryFile[];
  /** 文件清单被 maxFiles 截断。 */
  truncated: boolean;
  testFiles: string[];
  testFileCount: number;
  hasTests: boolean;
  buildConfigs: BuildConfig[];
  /** 从 scripts / pom / Makefile 推断出的可执行验收命令。 */
  verifyCandidates: string[];
  totals: { files: number; scanned: number; tokensEstimate: number };
}

export interface BuildInventoryOptions {
  maxFiles?: number;
  maxScannedFiles?: number;
  maxSymbolsPerFile?: number;
  maxExcerptLines?: number;
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "target",
  "dist",
  "build",
  ".venv",
  "venv",
  "__pycache__",
  "coverage",
  ".idea",
  ".vscode",
]);

const BUILD_FILES = ["package.json", "pom.xml", "pyproject.toml", "Makefile", "makefile", "go.mod"];

const SYMBOL_PATTERNS: ReadonlyArray<{ test: RegExp; pattern: RegExp }> = [
  {
    test: /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/,
    pattern: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm,
  },
  { test: /\.py$/, pattern: /^\s*(?:async\s+)?(?:def|class)\s+(\w+)/gm },
  {
    test: /\.java$/,
    pattern:
      /^\s*(?:(?:public|private|protected|static|final|abstract)\s+)*(?:class|interface|enum|record)\s+(\w+)|^\s*(?:public|private|protected)\s+[\w<>[\],\s]+\s+(\w+)\s*\(/gm,
  },
  { test: /\.go$/, pattern: /^\s*func\s+(?:\([^)]*\)\s*)?(\w+)/gm },
];

export async function buildInventory(
  repoPath: string,
  options: BuildInventoryOptions = {},
): Promise<Inventory> {
  const maxFiles = options.maxFiles ?? 2000;
  const maxScannedFiles = options.maxScannedFiles ?? 400;
  const maxSymbolsPerFile = options.maxSymbolsPerFile ?? 40;
  const maxExcerptLines = options.maxExcerptLines ?? 200;

  const paths: string[] = [];
  await walk(repoPath, "", paths, maxFiles);
  paths.sort();
  const truncated = paths.length > maxFiles;
  const listed = paths.slice(0, maxFiles);

  const files: InventoryFile[] = [];
  for (const [index, path] of listed.entries()) {
    if (index >= maxScannedFiles) {
      files.push({ path, lines: 0, symbols: [] });
      continue;
    }
    const scanned = await scanFile(join(repoPath, path), maxSymbolsPerFile);
    files.push({ path, lines: scanned.lines, symbols: scanned.symbols });
  }

  const testFiles = listed.filter((path) => isTestFile(path));
  const buildConfigs = await readBuildConfigs(repoPath, maxExcerptLines);

  return {
    files,
    truncated,
    testFiles,
    testFileCount: testFiles.length,
    hasTests: testFiles.length > 0,
    buildConfigs,
    verifyCandidates: verifyCandidates(buildConfigs),
    totals: {
      files: listed.length,
      scanned: Math.min(listed.length, maxScannedFiles),
      tokensEstimate: 0,
    },
  };
}

async function walk(root: string, relDir: string, out: string[], maxFiles: number): Promise<void> {
  if (out.length > maxFiles) return;
  const entries = await readdir(join(root, relDir), { withFileTypes: true });
  for (const entry of entries) {
    const relPath = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await walk(root, relPath, out, maxFiles);
    } else if (entry.isFile()) {
      out.push(relPath);
      if (out.length > maxFiles) return;
    }
  }
}

async function scanFile(
  absPath: string,
  maxSymbols: number,
): Promise<{ lines: number; symbols: string[] }> {
  let text: string;
  try {
    text = await readFile(absPath, "utf8");
  } catch {
    return { lines: 0, symbols: [] };
  }
  if (text.includes("\u0000")) return { lines: 0, symbols: [] };

  const lines = text.split("\n");
  const lineCount = lines.length - (text.endsWith("\n") || text === "" ? 1 : 0);
  const symbols: string[] = [];
  const matcher = SYMBOL_PATTERNS.find((candidate) => candidate.test.test(absPath));
  if (matcher) {
    for (const match of text.matchAll(matcher.pattern)) {
      const name = match[1] ?? match[2];
      if (name === undefined || symbols.includes(name)) continue;
      symbols.push(name);
      if (symbols.length >= maxSymbols) break;
    }
  }
  return { lines: lineCount, symbols };
}

async function readBuildConfigs(repoPath: string, maxLines: number): Promise<BuildConfig[]> {
  const found: BuildConfig[] = [];
  for (const name of BUILD_FILES) {
    let text: string;
    try {
      text = await readFile(join(repoPath, name), "utf8");
    } catch {
      continue;
    }
    const lines = text.split("\n");
    const excerpt = lines.slice(0, maxLines).join("\n");
    found.push({ path: name, excerpt });
  }
  return found;
}

/** 从构建配置推断候选验收命令，顺序固定、去重。 */
export function verifyCandidates(configs: readonly BuildConfig[]): string[] {
  const out: string[] = [];
  const add = (command: string): void => {
    if (!out.includes(command)) out.push(command);
  };

  for (const config of configs) {
    if (config.path === "package.json") {
      const scripts = parsePackageScripts(config.excerpt);
      if (scripts.build !== undefined) add("npm run build");
      if (scripts.test !== undefined) add("npm test");
    }
    if (config.path === "pom.xml") add("mvn test");
    if (config.path === "Makefile" || config.path === "makefile") {
      if (/^test\s*:/m.test(config.excerpt)) add("make test");
    }
    if (config.path === "pyproject.toml") {
      if (/pytest/i.test(config.excerpt)) add("pytest -q");
    }
    if (config.path === "go.mod") add("go test ./...");
  }
  return out;
}

function parsePackageScripts(excerpt: string): { test?: string; build?: string } {
  try {
    const parsed = JSON.parse(excerpt) as { scripts?: Record<string, string> };
    return { test: parsed.scripts?.test, build: parsed.scripts?.build };
  } catch {
    // excerpt 可能因为超过 200 行被截断，退化为正则
    const test = /"test"\s*:\s*"([^"]+)"/.exec(excerpt)?.[1];
    const build = /"build"\s*:\s*"([^"]+)"/.exec(excerpt)?.[1];
    return { test, build };
  }
}

/** 供 CLI/日志使用：仓库根路径解析（避免相对路径歧义）。 */
export function resolveRepo(repoPath: string): string {
  return resolve(repoPath);
}
