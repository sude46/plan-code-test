/**
 * 只读工具与写文件（docs/02-design.md §2.1、§4）
 *
 * 读：不设上限，但路径必须在仓库内。
 * 写：先过 guardWrite 的四道校验；oldText 只认唯一匹配，0 或多 → PATCH_CONFLICT。
 */
import { appendFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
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
  const content = lines.slice(start, end).join("\n") + (end < lines.length ? "\n" : "");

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

export interface WriteFileInput {
  repoRoot: string;
  authorizedFiles: readonly string[];
  stage: StepKind;
  edit: Edit;
}

export async function writeFileTool(input: WriteFileInput): Promise<void> {
  const { edit } = input;
  const outcome = await guardWrite({
    repoRoot: input.repoRoot,
    authorizedFiles: input.authorizedFiles,
    stage: input.stage,
    path: edit.path,
    op: edit.op,
  });
  if (!outcome.ok) {
    throw new ToolError(outcome.code, outcome.reason, { path: edit.path, op: edit.op });
  }

  const absPath = resolve(input.repoRoot, outcome.relPath);

  if (edit.op === "create") {
    await mkdir(dirname(absPath), { recursive: true });
    await writeFile(absPath, edit.newText ?? "", "utf8");
    return;
  }

  if (edit.op === "append") {
    await appendFile(absPath, edit.newText ?? "", "utf8");
    return;
  }

  if (edit.op === "delete") {
    try {
      await rm(absPath);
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
}

interface PatchCandidate {
  /** 1-based 行号。 */
  line: number;
  /** 命中所在行原文。 */
  context: string;
  /** 命中在全文中的字符偏移，供内部使用。 */
  index: number;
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
