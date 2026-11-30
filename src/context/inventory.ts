/**
 * planner 的预组装 inventory（docs/02-design.md §9.3，决策见 03-decisions.md D5）
 *
 * planner 没有工具，所有“现状”都必须在这里：文件清单、行数、符号、
 * 构建配置关键段、测试清单、可用的 verify 候选。
 */
import { readdir, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

import { isTestFile } from "../tools/guard.ts";
import { profileArtifacts, type ArtifactProfile } from "./artifacts.ts";
import { extractSignatures, extractTestPatterns } from "./signatures.ts";

export interface InventoryFile {
  path: string;
  /** 未扫描的文件为 0（见 D5 的扫描上限）。 */
  lines: number;
  symbols: string[];
  /** 引用了该文件（按文件名去扩展名匹配）的其他文件，最多 5 个。 */
  references: string[];
  /** 方法/构造器签名（参数与返回类型），让 planner/coder 不用猜 API。 */
  signatures: string[];
  /** 测试文件里的登录/Actor/清理关键行。 */
  testPatterns: string[];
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
  /** migration / DDL / 测试配置的摘要，供 planner/coder 写 SQL 前确认列。 */
  schemas: BuildConfig[];
  /** HTML/JSONL/CSV/JSON 输入的结构画像，供数据任务直接看字段与选择器。 */
  artifacts?: ArtifactProfile[];
  /** 从 scripts / pom / Makefile 推断出的可执行验收命令。 */
  verifyCandidates: string[];
  totals: { files: number; scanned: number; tokensEstimate: number };
}

export interface BuildInventoryOptions {
  maxFiles?: number;
  maxScannedFiles?: number;
  maxSymbolsPerFile?: number;
  maxExcerptLines?: number;
  maxArtifactFiles?: number;
  maxArtifactBytes?: number;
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

const SCAN_SOURCE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|java|kt|kts|py|go|rs|cs|rb|php|c|h|cc|cpp|hpp|swift|scala)$/i;
const SCAN_CONFIG = /\.(?:json|ya?ml|toml|xml|gradle)$/i;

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

  // 扫描预算优先给源码/测试；否则 .local、README 等字母序靠前的文件会把
  // 真正的测试挤出 maxScannedFiles，导致相关性排序拿不到测试内容。
  const scanOrder = [...listed].sort(
    (left, right) => scanPriority(right) - scanPriority(left) || left.localeCompare(right),
  );
  const scannedPaths = new Set(scanOrder.slice(0, maxScannedFiles));

  const files: InventoryFile[] = [];
  for (const path of listed) {
    if (!scannedPaths.has(path)) {
      files.push({ path, lines: 0, symbols: [], references: [], signatures: [], testPatterns: [] });
      continue;
    }
    const scanned = await scanFile(join(repoPath, path), maxSymbolsPerFile);
    files.push({
      path,
      lines: scanned.lines,
      symbols: scanned.symbols,
      references: [],
      signatures: scanned.signatures,
      testPatterns: scanned.testPatterns,
    });
  }

  await attachReferences(repoPath, files);
  const testFiles = listed.filter((path) => isTestFile(path));
  const buildConfigs = await readBuildConfigs(repoPath, maxExcerptLines);
  const schemas = await readSchemaFiles(repoPath, listed, maxExcerptLines);
  const artifacts = await profileArtifacts(repoPath, listed, {
    maxFiles: options.maxArtifactFiles,
    maxBytes: options.maxArtifactBytes,
  });

  return {
    files,
    truncated,
    testFiles,
    testFileCount: testFiles.length,
    hasTests: testFiles.length > 0,
    buildConfigs,
    schemas,
    artifacts,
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

/** 反查引用：按“文件名去扩展名”在已扫描文件内容里找，最多 5 个。 */
async function attachReferences(repoPath: string, files: InventoryFile[]): Promise<void> {
  const scanned = files.filter((file) => file.lines > 0);
  const texts = new Map<string, string>();
  for (const file of scanned) {
    try {
      texts.set(file.path, await readFile(join(repoPath, file.path), "utf8"));
    } catch {
      // 读不到就跳过
    }
  }
  for (const file of scanned) {
    const token = basename(file.path).replace(/\.[^.]+$/, "");
    if (token === "") continue;
    for (const [other, text] of texts) {
      if (other === file.path) continue;
      if (text.includes(token)) {
        file.references.push(other);
        if (file.references.length >= 5) break;
      }
    }
  }
}

async function scanFile(
  absPath: string,
  maxSymbols: number,
): Promise<{ lines: number; symbols: string[]; signatures: string[]; testPatterns: string[] }> {
  let text: string;
  try {
    text = await readFile(absPath, "utf8");
  } catch {
    return { lines: 0, symbols: [], signatures: [], testPatterns: [] };
  }
  if (text.includes("\u0000")) {
    return { lines: 0, symbols: [], signatures: [], testPatterns: [] };
  }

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
  return {
    lines: lineCount,
    symbols,
    signatures: extractSignatures(absPath, text),
    testPatterns: extractTestPatterns(text),
  };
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

const SCHEMA_PATH =
  /(?:^|\/)(?:db\/migration\/.*\.sql|schema[^/]*\.sql|application-test\.ya?ml)$/i;

async function readSchemaFiles(
  repoPath: string,
  paths: readonly string[],
  maxLines: number,
): Promise<BuildConfig[]> {
  const found: BuildConfig[] = [];
  for (const path of paths.filter((file) => SCHEMA_PATH.test(file)).slice(0, 60)) {
    let text: string;
    try {
      text = await readFile(join(repoPath, path), "utf8");
    } catch {
      continue;
    }
    const excerpt = path.toLowerCase().endsWith(".sql")
      ? summarizeSql(text)
      : text.split("\n").slice(0, maxLines).join("\n");
    found.push({ path, excerpt: excerpt.slice(0, 2000) });
  }
  return found;
}

/** SQL migration → `table(col, col, ...)` 摘要；让 agent 不用猜列名。 */
function summarizeSql(text: string): string {
  const tables: string[] = [];
  const pattern =
    /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"']?([A-Za-z0-9_]+)[`"']?\s*\(([\s\S]*?)\)\s*;/gi;
  for (const match of text.matchAll(pattern)) {
    const name = match[1] ?? "";
    const body = match[2] ?? "";
    const columns: string[] = [];
    for (const rawLine of body.split("\n")) {
      const line = rawLine.trim();
      if (line === "" || /^(?:PRIMARY|CONSTRAINT|FOREIGN|UNIQUE|KEY|INDEX|CHECK)\b/iu.test(line)) {
        continue;
      }
      const column = /^[`"']?([A-Za-z_][A-Za-z0-9_]*)[`"']?\s+/u.exec(line)?.[1];
      if (column !== undefined && !columns.includes(column)) columns.push(column);
    }
    tables.push(`${name}(${columns.join(", ")})`);
    if (tables.join("; ").length > 1800) break;
  }
  return tables.length > 0 ? tables.join("; ") : text.slice(0, 500);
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

/** 扫描优先级：测试/源码 > 配置文件 > 普通文件 > 点目录。 */
function scanPriority(path: string): number {
  const segments = path.split("/");
  if (segments.some((segment) => segment.startsWith("."))) return 0;
  if (isTestFile(path) || SCAN_SOURCE.test(path)) return 3;
  if (SCAN_CONFIG.test(path)) return 2;
  return 1;
}

/** 供 CLI/日志使用：仓库根路径解析（避免相对路径歧义）。 */
export function resolveRepo(repoPath: string): string {
  return resolve(repoPath);
}
