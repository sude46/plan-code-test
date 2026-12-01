/**
 * 写文件前的四道校验（docs/02-design.md §4.1）与两段式测试哈希（§4.2）
 *
 * 顺序：白名单 → 阶段规则（测试文件）→ 仓库边界（含符号链接）→ 受保护配置
 * 越权一律 TOOL_DENIED；哈希不符一律 TEST_TAMPERED。
 */
import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { StepKind } from "../protocol/schema.ts";

export type WriteOp = "replace" | "create" | "delete" | "append";

export interface GuardInput {
  repoRoot: string;
  /** 当前 step 的授权文件（仓库相对路径）。 */
  authorizedFiles: readonly string[];
  stage: StepKind;
  /** 仓库相对路径；不接受绝对路径。 */
  path: string;
  op: WriteOp;
  /** 该路径是否由本次 run 新建（bootstrap 可修改/删除自己刚建的测试）。 */
  createdByRun?: boolean;
  /** re-bootstrap：允许重写本次 run 新建的测试文件（只限 createdByRun）。 */
  allowTestRewrite?: boolean;
}

export type GuardOutcome =
  | { ok: true; relPath: string }
  | { ok: false; code: "TOOL_DENIED"; reason: string };

const TEST_DIRS = new Set(["test", "tests", "__tests__", "spec"]);
const TEST_FILE = /(?:\.test\.[^.]+|_test\.go)$/;
const PROTECTED_DIRS = new Set([".github"]);
const PROTECTED_FILES: readonly RegExp[] = [
  /^package\.json$/,
  /^tsconfig[^/]*\.json$/,
  /^jest\.config\..+$/,
  /^vitest\.config\..+$/,
  /^pytest\.ini$/,
  /^conftest\.py$/,
];

/** 只认 *.test.*、Go 的 *_test.go 与 test/tests/__tests__/spec 目录（AGENTS §4 的定义）。 */
export function isTestFile(relPath: string): boolean {
  const segments = toSegments(relPath);
  const name = segments.at(-1) ?? "";
  if (TEST_FILE.test(name)) return true;
  return segments.slice(0, -1).some((segment) => TEST_DIRS.has(segment));
}

export async function guardWrite(input: GuardInput): Promise<GuardOutcome> {
  const normalized = normalizeRelative(input.path);
  if (normalized === undefined) {
    return deny(`路径必须是仓库内的相对路径，拒绝：${JSON.stringify(input.path)}`);
  }

  const authorized = new Set(
    input.authorizedFiles
      .map((file) => normalizeRelative(file))
      .filter((file): file is string => file !== undefined),
  );
  if (!authorized.has(normalized)) {
    return deny(`路径不在当前 step 的授权文件列表里：${normalized}`);
  }

  const inside = await isInsideRepo(input.repoRoot, normalized);
  if (!inside) {
    return deny(`路径越出任务仓库：${normalized}`);
  }

  const absPath = resolve(input.repoRoot, normalized);
  const exists = await pathExists(absPath);
  const policy = checkStagePolicy(
    input.stage,
    normalized,
    input.op,
    exists,
    input.createdByRun === true,
    input.allowTestRewrite === true,
  );
  if (policy !== undefined) {
    return deny(policy);
  }

  return { ok: true, relPath: normalized };
}

/** 受保护配置：任何阶段都不允许改（bootstrap 只能新建 CI / 测试文件）。 */
function checkStagePolicy(
  stage: StepKind,
  relPath: string,
  op: WriteOp,
  exists: boolean,
  createdByRun: boolean,
  allowTestRewrite = false,
): string | undefined {
  const segments = toSegments(relPath);
  const name = segments.at(-1) ?? "";
  const dirs = segments.slice(0, -1);

  const protectedFile = PROTECTED_FILES.some((pattern) => pattern.test(name));
  if (protectedFile) {
    return `受保护文件不允许修改：${relPath}`;
  }

  const inProtectedDir = dirs.some((dir) => PROTECTED_DIRS.has(dir));
  if (inProtectedDir) {
    if (stage !== "bootstrap" || op !== "create" || exists) {
      return `CI 配置只允许在 bootstrap 阶段新建：${relPath}`;
    }
    return undefined;
  }

  // bootstrap 只负责补测试（以及上面的 CI 新建），不能顺手改生产代码。
  if (stage === "bootstrap" && !isTestFile(relPath)) {
    return `bootstrap 阶段只允许新建测试/CI 文件：${relPath}`;
  }

  if (!isTestFile(relPath)) return undefined;

  if (stage !== "bootstrap") {
    // re-bootstrap 例外：只允许改/删本次 run 自己新建的测试。
    if (allowTestRewrite && createdByRun) return undefined;
    return `${stage} 阶段测试文件只读：${relPath}`;
  }
  // bootstrap：只能改/删本次 run 自己新建的测试，其他已有测试仍只读
  if (op !== "create" && !createdByRun) {
    return `bootstrap 阶段不允许 ${op} 已有测试文件：${relPath}`;
  }
  if (exists && !createdByRun) {
    return `bootstrap 阶段不允许覆盖已有测试文件：${relPath}`;
  }
  return undefined;
}

export function normalizeRelative(path: string): string | undefined {
  if (path === "" || isAbsolute(path) || path.includes("\\")) return undefined;
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return undefined;
  }
  return segments.join("/");
}

function toSegments(relPath: string): string[] {
  return relPath.split("/").filter((segment) => segment !== "");
}

export async function isInsideRepo(repoRoot: string, relPath: string): Promise<boolean> {
  const root = await realpath(repoRoot);
  const target = resolve(root, relPath);
  if (!isInside(root, target)) return false;

  // 解析符号链接：目标或其最近的已存在祖先必须仍在仓库内
  let anchor = target;
  let realTarget: string;
  for (;;) {
    try {
      realTarget = await realpath(anchor);
      break;
    } catch {
      const parent = dirname(anchor);
      if (parent === anchor) return false;
      anchor = parent;
    }
  }
  return isInside(root, realTarget);
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).includes(".."));
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function deny(reason: string): GuardOutcome {
  return { ok: false, code: "TOOL_DENIED", reason };
}

// ---------------------------------------------------------------------------
// 两段式哈希（§4.2）
// ---------------------------------------------------------------------------

export type HashSnapshot = Record<string, string>;

export interface SnapshotDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

export type TamperCheck =
  | { ok: true }
  | { ok: false; code: "TEST_TAMPERED"; reason: string; diff: SnapshotDiff };

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
]);

/** 当前工作副本里全部测试文件的 SHA-256（键为仓库相对路径，已排序）。 */
export async function hashTestFiles(repoRoot: string): Promise<HashSnapshot> {
  const files: string[] = [];
  await walk(repoRoot, "", files);
  files.sort();

  const snapshot: HashSnapshot = {};
  for (const relPath of files) {
    const content = await readFile(join(repoRoot, relPath));
    snapshot[relPath] = createHash("sha256").update(content).digest("hex");
  }
  return snapshot;
}

async function walk(root: string, relDir: string, out: string[]): Promise<void> {
  const entries = await readdir(join(root, relDir), { withFileTypes: true });
  for (const entry of entries) {
    const relPath = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await walk(root, relPath, out);
      continue;
    }
    if (entry.isFile() && isTestFile(relPath)) {
      out.push(relPath);
    }
  }
}

export function diffSnapshots(before: HashSnapshot, after: HashSnapshot): SnapshotDiff {
  const added = Object.keys(after).filter((path) => !(path in before)).sort();
  const removed = Object.keys(before).filter((path) => !(path in after)).sort();
  const changed = Object.keys(before)
    .filter((path) => path in after && before[path] !== after[path])
    .sort();
  return { added, removed, changed };
}

/** H0：已有测试文件不许变；bootstrap 允许新增。 */
export function verifyH0(h0: HashSnapshot, current: HashSnapshot): TamperCheck {
  const diff = diffSnapshots(h0, current);
  if (diff.removed.length > 0 || diff.changed.length > 0) {
    return {
      ok: false,
      code: "TEST_TAMPERED",
      reason: `bootstrap 改动了已有测试文件（changed=${diff.changed.join(",") || "-"}，removed=${diff.removed.join(",") || "-"}）`,
      diff,
    };
  }
  return { ok: true };
}

/** H1：冻结后测试文件必须完全一致（新增 / 删除 / 修改都算）。 */
export function verifyH1(h1: HashSnapshot, current: HashSnapshot): TamperCheck {
  const diff = diffSnapshots(h1, current);
  if (diff.added.length > 0 || diff.removed.length > 0 || diff.changed.length > 0) {
    return {
      ok: false,
      code: "TEST_TAMPERED",
      reason:
        `测试文件在 H1 冻结后被改动（added=${diff.added.join(",") || "-"}，` +
        `removed=${diff.removed.join(",") || "-"}，changed=${diff.changed.join(",") || "-"}）`,
      diff,
    };
  }
  return { ok: true };
}
