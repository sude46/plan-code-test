/**
 * 原始代码块协议（P0 地基，docs/03-decisions.md D28）
 *
 * 模型输出：
 *   ```python path=ingest/x.py op=create
 *   <原始代码，不转义>
 *   ```
 *
 * 只认显式带 path 的代码围栏；没有 path 的围栏（例如示例 JSON）忽略。
 */
import { normalizeRelative } from "../tools/guard.ts";

export interface CodeBlock {
  path: string;
  op: "create" | "append" | "replace";
  lineStart?: number;
  lineEnd?: number;
  language?: string;
  content: string;
}

export interface ParsedBlocks {
  blocks: CodeBlock[];
  errors: string[];
}

const FENCE = /^```([^\n]*)\n([\s\S]*?)^```[ \t]*$/gm;

export function parseCodeBlocks(text: string): ParsedBlocks {
  const blocks: CodeBlock[] = [];
  const errors: string[] = [];

  for (const match of text.matchAll(FENCE)) {
    const header = (match[1] ?? "").trim();
    const content = match[2] ?? "";
    const tokens = header.split(/\s+/).filter((token) => token !== "");
    const attrs = new Map<string, string>();
    let language: string | undefined;

    for (const token of tokens) {
      const eq = token.indexOf("=");
      if (eq === -1) {
        language ??= token;
        continue;
      }
      attrs.set(token.slice(0, eq), token.slice(eq + 1));
    }

    const path = attrs.get("path");
    if (path === undefined) continue; // 普通代码示例，忽略

    const normalized = normalizeRelative(path);
    if (normalized === undefined) {
      errors.push(`非法路径：${path}`);
      continue;
    }

    const op = attrs.get("op") ?? "create";
    if (op !== "create" && op !== "append" && op !== "replace") {
      errors.push(`不支持的 op：${op}（只允许 create / append / replace）`);
      continue;
    }

    if (op === "replace") {
      const range = /^(\d+)-(\d+)$/.exec(attrs.get("lines") ?? "");
      if (range === null) {
        errors.push(`replace 必须用 lines=起-止 指定行范围：${normalized}`);
        continue;
      }
      blocks.push({
        path: normalized,
        op,
        lineStart: Number(range[1]),
        lineEnd: Number(range[2]),
        language,
        content,
      });
      continue;
    }

    blocks.push({ path: normalized, op, language, content });
  }

  return { blocks, errors };
}
