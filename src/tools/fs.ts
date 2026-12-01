/**
 * 只读工具与写文件（docs/02-design.md §2.1、§4）
 *
 * 读：不设上限，但路径必须在仓库内。
 * 写：先过 guardWrite 的四道校验；oldText 只认唯一匹配，0 或多 → PATCH_CONFLICT。
 */
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
import { dirname, join, resolve } from "node:path";

import type { Edit, FailureCode, StepKind } from "../protocol/schema.ts";
import { guardWrite, isInsideRepo, normalizeRelative } from "./guard.ts";

export class ToolError extends Error {
  override readonly name = "ToolError";
  readonly code: FailureCode;
  readonly details?: Record<string, unknown>;

  constructor(code: FailureCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv"]);

export interface ReadFileInput {
  repoRoot: string;
  path: string;
  /** 1-based，默认 1。 */
  offset?: number;
  /** 省略表示读到文件末尾。 */
  limit?: number;
  /** 给每行加行号（ACI 查看器；默认关闭）。 */
  numbered?: boolean;
}

export interface ReadFileResult {
  path: string;
  content: string;
  totalLines: number;
  truncated: boolean;
}

export async function readFileTool(input: ReadFileInput): Promise<ReadFileResult> {
  const relPath = await requireInside(input.repoRoot, input.path);
  let text: string;
  try {
    text = await readFile(resolve(input.repoRoot, relPath), "utf8");
  } catch {
    throw new ToolError("TOOL_DENIED", `文件不存在或不可读：${relPath}`);
  }

  const offset = Math.max(1, input.offset ?? 1);
  const lines = text.split("\n");
  const start = offset - 1;
  const end = input.limit === undefined ? lines.length : start + Math.max(0, input.limit);
  const rawContent = lines.slice(start, end).join("\n") + (end < lines.length ? "\n" : "");
  const content = input.numbered === true
    ? rawContent
        .split("\n")
        .map((line, index) => `${String(start + index + 1).padStart(4, " ")}| ${line}`)
        .join("\n")
    : rawContent;

  return {
    path: relPath,
    content,
    totalLines: lines.length - (text.endsWith("\n") || text === "" ? 1 : 0),
    truncated: end < lines.length,
  };
}

export interface ListFilesInput {
  repoRoot: string;
  maxEntries?: number;
}

export interface ListFilesResult {
  files: string[];
  truncated: boolean;
}

export async function listFilesTool(input: ListFilesInput): Promise<ListFilesResult> {
  const maxEntries = input.maxEntries ?? 10_000;
  const files: string[] = [];
  let truncated = false;

  const walk = async (relDir: string): Promise<void> => {
    if (truncated) return;
    const entries = await readdir(join(input.repoRoot, relDir), { withFileTypes: true });
    for (const entry of entries) {
      if (files.length >= maxEntries) {
        truncated = true;
        return;
      }
      const relPath = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(relPath);
      } else if (entry.isFile()) {
        files.push(relPath);
      }
    }
  };

  await walk("");
  files.sort();
  return { files, truncated };
}

export interface GrepInput {
  repoRoot: string;
  pattern: string;
  maxMatches?: number;
}

export interface GrepMatch {
  path: string;
  line: number;
  text: string;
}

export interface GrepResult {
  matches: GrepMatch[];
  truncated: boolean;
}

export async function grepTool(input: GrepInput): Promise<GrepResult> {
  let regex: RegExp;
  try {
    regex = new RegExp(input.pattern);
  } catch {
    throw new ToolError("TOOL_DENIED", `非法正则：${input.pattern}`);
  }

  const maxMatches = input.maxMatches ?? 200;
  const { files } = await listFilesTool({ repoRoot: input.repoRoot });
  const matches: GrepMatch[] = [];
  let truncated = false;

  for (const relPath of files) {
    if (truncated) break;
    let text: string;
    try {
      text = await readFile(resolve(input.repoRoot, relPath), "utf8");
    } catch {
      continue;
    }
    if (text.includes("\u0000")) continue;

    const lines = text.split("\n");
    for (const [index, line] of lines.entries()) {
      if (!regex.test(line)) continue;
      if (matches.length >= maxMatches) {
        truncated = true;
        break;
      }
      matches.push({ path: relPath, line: index + 1, text: line });
    }
  }

  return { matches, truncated };
}

/** append 的跨步跟踪：本 run create 过的文件 + 上次写入后的 hash。 */
export interface CreatedFiles {
  created: Set<string>;
  hashes: Map<string, string>;
}

export interface WriteFileInput {
  repoRoot: string;
  authorizedFiles: readonly string[];
  stage: StepKind;
  edit: Edit;
  tracking?: CreatedFiles;
  /** re-bootstrap：允许重写本次 run 新建的测试。 */
  allowTestRewrite?: boolean;
}

/** 写入后立刻语法检查；失败则回滚（SWE-agent 的 lint guardrail）。 */
async function lintOrRestore(
  absPath: string,
  relPath: string,
  original: string | undefined,
): Promise<void> {
  const command = lintCommand(relPath);
  if (command === undefined) return;
  try {
    await exec(command[0] as string, [...command.slice(1), absPath], { timeout: 10_000, maxBuffer: 1_000_000 });
  } catch (error) {
    if (original === undefined) {
      await rm(absPath, { force: true });
      throw new ToolError("COMPILE_ERROR", `语法检查失败，已删除新文件 ${relPath}：${lintMessage(error)}`);
    }
    await writeFile(absPath, original, "utf8");
    throw new ToolError("COMPILE_ERROR", `语法检查失败，已回滚 ${relPath}：${lintMessage(error)}`);
  }
}

function lintCommand(relPath: string): string[] | undefined {
  if (relPath.endsWith(".py")) {
    return [
      "python3",
      "-c",
      "import sys;compile(open(sys.argv[1], encoding='utf-8').read(), sys.argv[1], 'exec')",
    ];
  }
  if (/\.(cjs|mjs|js)$/.test(relPath)) return ["node", "--check"];
  return undefined;
}

function lintMessage(error: unknown): string {
  const err = error as { stderr?: string; message?: string };
  return (err.stderr ?? err.message ?? "").trim().slice(0, 800);
}

export async function writeFileTool(input: WriteFileInput): Promise<void> {
  const { edit } = input;
  const outcome = await guardWrite({
    repoRoot: input.repoRoot,
    authorizedFiles: input.authorizedFiles,
    stage: input.stage,
    path: edit.path,
    op: edit.op,
    createdByRun: input.tracking?.created.has(normalizeRelative(edit.path) ?? ""),
    ...(input.allowTestRewrite === undefined ? {} : { allowTestRewrite: input.allowTestRewrite }),
  });
  if (!outcome.ok) {
    throw new ToolError(outcome.code, outcome.reason, { path: edit.path, op: edit.op });
  }

  const absPath = resolve(input.repoRoot, outcome.relPath);
  const tracking = input.tracking;

  const original = edit.op === "create" ? undefined : await readFile(absPath, "utf8").catch(() => undefined);

  if (edit.op === "create") {
    const content = edit.newText ?? "";
    await mkdir(dirname(absPath), { recursive: true });
    await writeFile(absPath, content, "utf8");
    await lintOrRestore(absPath, outcome.relPath, original);
    tracking?.created.add(outcome.relPath);
    tracking?.hashes.set(outcome.relPath, sha256(content));
    return;
  }

  if (edit.op === "append") {
    if (tracking === undefined || !tracking.created.has(outcome.relPath)) {
      throw new ToolError(
        "PATCH_CONFLICT",
        `append 只允许本次 run 创建的文件：${outcome.relPath}。已存在文件请改用 replace（oldText 精确匹配要替换的片段）或 create 新文件；不要重试 append。`,
      );
    }
    const current = await readFile(absPath, "utf8").catch(() => undefined);
    if (current === undefined || sha256(current) !== tracking.hashes.get(outcome.relPath)) {
      throw new ToolError("PATCH_CONFLICT", `文件在两次写入之间被改动：${outcome.relPath}`);
    }
    const next = current + (edit.newText ?? "");
    await writeFile(absPath, next, "utf8");
    await lintOrRestore(absPath, outcome.relPath, original);
    tracking.hashes.set(outcome.relPath, sha256(next));
    return;
  }

  if (edit.op === "delete") {
    try {
      await rm(absPath);
      tracking?.created.delete(outcome.relPath);
      tracking?.hashes.delete(outcome.relPath);
    } catch {
      throw new ToolError("TOOL_DENIED", `要删除的文件不存在：${outcome.relPath}`);
    }
    return;
  }

  let current: string;
  try {
    current = await readFile(absPath, "utf8");
  } catch {
    throw new ToolError("TOOL_DENIED", `要修改的文件不存在：${outcome.relPath}`);
  }

  if (edit.lineStart !== undefined && edit.lineEnd !== undefined) {
    const lines = current.split("\n");
    const start = edit.lineStart - 1;
    const end = edit.lineEnd;
    if (start < 0 || end > lines.length || start >= end) {
      throw new ToolError("PATCH_CONFLICT", `行范围越界：${edit.lineStart}-${edit.lineEnd}`);
    }
    const next = [
      ...lines.slice(0, start),
      ...(edit.newText ?? "").split("\n"),
      ...lines.slice(end),
    ].join("\n");
    await writeFile(absPath, next, "utf8");
    await lintOrRestore(absPath, outcome.relPath, original);
    if (tracking?.created.has(outcome.relPath)) {
      tracking.hashes.set(outcome.relPath, sha256(next));
    }
    return;
  }

  const oldText = edit.oldText ?? "";
  const candidates = findCandidates(current, oldText);
  if (candidates.length !== 1) {
    throw new ToolError(
      "PATCH_CONFLICT",
      candidates.length === 0
        ? `oldText 在 ${outcome.relPath} 中 0 个匹配`
        : `oldText 在 ${outcome.relPath} 中 ${candidates.length} 个匹配，必须唯一`,
      { path: outcome.relPath, candidates },
    );
  }

  const index = candidates[0]?.index ?? 0;
  const next = current.slice(0, index) + (edit.newText ?? "") + current.slice(index + oldText.length);
  await writeFile(absPath, next, "utf8");
  await lintOrRestore(absPath, outcome.relPath, original);
  if (tracking?.created.has(outcome.relPath)) {
    tracking.hashes.set(outcome.relPath, sha256(next));
  }
}

interface PatchCandidate {
  /** 1-based 行号。 */
  line: number;
  /** 命中所在行原文。 */
  context: string;
  /** 命中在全文中的字符偏移，供内部使用。 */
  index: number;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function findCandidates(content: string, oldText: string): PatchCandidate[] {
  if (oldText === "") return [];
  const candidates: PatchCandidate[] = [];
  let from = 0;
  for (;;) {
    const index = content.indexOf(oldText, from);
    if (index === -1) break;
    const line = content.slice(0, index).split("\n").length;
    const lineText = content.split("\n")[line - 1] ?? "";
    candidates.push({ line, context: lineText, index });
    from = index + 1;
  }
  return candidates;
}

async function requireInside(repoRoot: string, path: string): Promise<string> {
  const normalized = normalizeRelative(path);
  if (normalized === undefined || !(await isInsideRepo(repoRoot, normalized))) {
    throw new ToolError("TOOL_DENIED", `路径越出任务仓库：${path}`);
  }
  return normalized;
}
