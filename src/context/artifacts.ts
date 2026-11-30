/**
 * 数据/工件画像（D61）
 *
 * 代码任务有 inventory，数据任务却没有“输入长什么样”。这里只提取结构：
 * HTML 的 class/data-*、JSONL 的字段、CSV 的表头、JSON 的顶层键。
 * 不把大文件正文塞进上下文，也不猜业务含义。
 */
import { open, stat } from "node:fs/promises";
import { join } from "node:path";

import { isTestFile } from "../tools/guard.ts";

export type ArtifactKind = "html" | "jsonl" | "csv" | "json";

export interface ArtifactProfile {
  path: string;
  kind: ArtifactKind;
  /** 已裁剪的结构摘要（≤maxChars）。 */
  excerpt: string;
}

export interface ArtifactProfileOptions {
  maxFiles?: number;
  /** 单文件最多读多少字节；超出只画像前缀。 */
  maxBytes?: number;
  maxChars?: number;
}

const ARTIFACT_EXTENSIONS: ReadonlyArray<{ test: RegExp; kind: ArtifactKind }> = [
  { test: /\.(?:html?|htm)$/iu, kind: "html" },
  { test: /\.(?:jsonl|ndjson)$/iu, kind: "jsonl" },
  { test: /\.(?:csv|tsv)$/iu, kind: "csv" },
  { test: /\.json$/iu, kind: "json" },
];

const MAX_FILE_BYTES = 1_000_000;

export function artifactKind(path: string): ArtifactKind | undefined {
  return ARTIFACT_EXTENSIONS.find((candidate) => candidate.test.test(path))?.kind;
}

/** 优先 data/fixtures 等输入目录，再按路径稳定排序。 */
function artifactPriority(path: string): number {
  const lower = path.toLowerCase();
  if (/(^|\/)(data|fixtures|samples|testdata|seed|snapshots)\//u.test(lower)) return 3;
  if (/\.(?:html?|htm|jsonl|ndjson|csv|tsv)$/u.test(lower)) return 2;
  return 1;
}

export async function profileArtifacts(
  repoRoot: string,
  candidates: readonly string[],
  options: ArtifactProfileOptions = {},
): Promise<ArtifactProfile[]> {
  const maxFiles = options.maxFiles ?? 8;
  const maxBytes = options.maxBytes ?? 200_000;
  const maxChars = options.maxChars ?? 800;

  const selected = candidates
    .filter((path) => !isTestFile(path) && artifactKind(path) !== undefined)
    .sort(
      (left, right) =>
        artifactPriority(right) - artifactPriority(left) || left.localeCompare(right),
    )
    .slice(0, maxFiles);

  const profiles: ArtifactProfile[] = [];
  for (const path of selected) {
    const kind = artifactKind(path);
    if (kind === undefined) continue;
    const absPath = join(repoRoot, path);
    const info = await stat(absPath).catch(() => undefined);
    if (info === undefined || info.size === 0) continue;
    if (info.size > MAX_FILE_BYTES) {
      profiles.push({
        path,
        kind,
        excerpt: `文件较大（${info.size} 字节），跳过画像；需要时用 read_file 看局部`,
      });
      continue;
    }

    const readLength = Math.min(info.size, maxBytes);
    let buffer: Buffer;
    try {
      const handle = await open(absPath, "r");
      try {
        buffer = Buffer.alloc(readLength);
        await handle.read(buffer, 0, readLength, 0);
      } finally {
        await handle.close();
      }
    } catch {
      continue;
    }

    const truncated = info.size > readLength;
    profiles.push({
      path,
      kind,
      excerpt: profileBuffer(kind, buffer, truncated, maxChars),
    });
  }
  return profiles;
}

function profileBuffer(
  kind: ArtifactKind,
  buffer: Buffer,
  truncated: boolean,
  maxChars: number,
): string {
  if (kind === "html") {
    // 选择器/属性名是 ASCII；用 latin1 避免 GBK 解码失败影响结构提取。
    return clip(profileHtml(buffer.toString("latin1"), truncated), maxChars);
  }
  const text = buffer.toString("utf8");
  if (kind === "jsonl") return clip(profileJsonl(text, truncated), maxChars);
  if (kind === "csv") return clip(profileCsv(text, truncated), maxChars);
  return clip(profileJson(text, truncated), maxChars);
}

function profileHtml(text: string, truncated: boolean): string {
  const classes = new Map<string, number>();
  for (const match of text.matchAll(/\bclass\s*=\s*["']([^"']*)["']/giu)) {
    for (const name of (match[1] ?? "").split(/\s+/u)) {
      if (name === "" || name.length > 60) continue;
      classes.set(name, (classes.get(name) ?? 0) + 1);
    }
  }
  const topClasses = [...classes.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 12);

  const attrs = new Map<string, { count: number; sample: string }>();
  for (const match of text.matchAll(/\b(data-[a-z0-9_-]+)\s*=\s*["']([^"']*)["']/giu)) {
    const name = (match[1] ?? "").toLowerCase();
    const value = match[2] ?? "";
    const current = attrs.get(name);
    if (current === undefined) {
      attrs.set(name, { count: 1, sample: value.slice(0, 80) });
    } else {
      current.count += 1;
    }
  }
  const topAttrs = [...attrs.entries()]
    .sort((left, right) => right[1].count - left[1].count || left[0].localeCompare(right[0]))
    .slice(0, 8);

  const lines = text.split("\n").length;
  const parts = [`${truncated ? "≥" : ""}${lines} 行`];
  parts.push(
    topClasses.length === 0
      ? "class：（未发现）"
      : `class：${topClasses.map(([name, count]) => `${name}×${count}`).join(", ")}`,
  );
  parts.push(
    topAttrs.length === 0
      ? "data-*：（未发现）"
      : `data-*：${topAttrs
          .map(([name, info]) => `${name}×${info.count}（样例=${info.sample || "空"}）`)
          .join(", ")}`,
  );
  return parts.join("; ");
}

function profileJsonl(text: string, truncated: boolean): string {
  const lines = text.split(/\r?\n/u).filter((line) => line.trim() !== "");
  const keys = new Set<string>();
  let sample = "";
  let parsed = 0;
  for (const line of lines.slice(0, 10)) {
    try {
      const value = JSON.parse(line) as unknown;
      if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
      for (const key of Object.keys(value)) keys.add(key);
      if (sample === "") sample = JSON.stringify(value).slice(0, 240);
      parsed += 1;
    } catch {
      // 截断/坏行不影响前几行画像
    }
  }
  return [
    `行数${truncated ? "≥" : ""}${lines.length}`,
    `字段：${[...keys].slice(0, 24).join(", ") || "（未解析出对象）"}`,
    `样本：${sample || "（无）"}`,
    parsed === 0 ? "提示：前几行不是合法 JSONL" : "",
  ]
    .filter((line) => line !== "")
    .join("; ");
}

function profileCsv(text: string, truncated: boolean): string {
  const lines = text.split(/\r?\n/u).filter((line) => line.trim() !== "");
  const delimiter = text.includes("\t") ? "\t" : ",";
  const header = (lines[0] ?? "").split(delimiter).slice(0, 30);
  const sample = (lines[1] ?? "").slice(0, 240);
  return [
    `行数${truncated ? "≥" : ""}${lines.length}`,
    `列：${header.join(" | ") || "（空）"}`,
    `样本：${sample || "（无）"}`,
  ].join("; ");
}

function profileJson(text: string, truncated: boolean): string {
  try {
    const value = JSON.parse(text) as unknown;
    if (Array.isArray(value)) {
      const first = value[0];
      const keys =
        first !== null && typeof first === "object" && !Array.isArray(first)
          ? Object.keys(first).slice(0, 24)
          : [];
      return `数组，长度=${value.length}; 元素字段：${keys.join(", ") || "（非对象）"}`;
    }
    if (value !== null && typeof value === "object") {
      return `对象，顶层字段：${Object.keys(value).slice(0, 30).join(", ")}`;
    }
    return `标量：${typeof value}`;
  } catch {
    return truncated ? "JSON 前缀被截断，无法解析" : "JSON 解析失败";
  }
}

export function renderArtifactIndex(
  profiles: readonly ArtifactProfile[],
  maxChars = 6000,
): string {
  if (profiles.length === 0) return "";
  const lines = ["数据/工件画像（解析输入前先看结构，不要猜字段/选择器）："];
  for (const profile of profiles) {
    lines.push(`- ${profile.path}（${profile.kind}）`);
    for (const line of profile.excerpt.split("\n")) lines.push(`  ${line}`);
  }
  return clip(lines.join("\n"), maxChars);
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…（已截断）`;
}
