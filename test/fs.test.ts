import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ToolError,
  grepTool,
  listFilesTool,
  readFileTool,
  writeFileTool,
} from "../src/tools/fs.ts";

async function withRepo(fn: (repo: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pct-fs-"));
  try {
    await mkdir(join(repoOf(dir), "src"), { recursive: true });
    await mkdir(join(repoOf(dir), "test"), { recursive: true });
    await mkdir(join(repoOf(dir), "node_modules", "dep"), { recursive: true });
    await writeFile(join(repoOf(dir), "src", "a.ts"), "line1\nline2\nline3\n");
    await writeFile(join(repoOf(dir), "src", "b.ts"), "export const b = 2;\n");
    await writeFile(join(repoOf(dir), "test", "a.test.ts"), "// test a\n");
    await writeFile(join(repoOf(dir), "node_modules", "dep", "index.js"), "// dep\n");
    await fn(repoOf(dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function repoOf(dir: string): string {
  return join(dir, "repo");
}

test("readFileTool：支持 offset / limit，并报告总行数与是否截断", async () => {
  await withRepo(async (repo) => {
    const full = await readFileTool({ repoRoot: repo, path: "src/a.ts" });
    assert.equal(full.totalLines, 3);
    assert.equal(full.content, "line1\nline2\nline3\n");
    assert.equal(full.truncated, false);

    const page = await readFileTool({ repoRoot: repo, path: "src/a.ts", offset: 2, limit: 1 });
    assert.equal(page.content, "line2\n");
    assert.equal(page.truncated, true);

    const tail = await readFileTool({ repoRoot: repo, path: "src/a.ts", offset: 3, limit: 5 });
    assert.equal(tail.content, "line3\n");
    assert.equal(tail.truncated, false);
  });
});

test("readFileTool：拒绝越界路径与不存在的文件", async () => {
  await withRepo(async (repo) => {
    await assert.rejects(
      () => readFileTool({ repoRoot: repo, path: "../outside.txt" }),
      (error: unknown) => error instanceof ToolError && error.code === "TOOL_DENIED",
    );
    await assert.rejects(
      () => readFileTool({ repoRoot: repo, path: "src/nope.ts" }),
      (error: unknown) => error instanceof ToolError && error.code === "TOOL_DENIED",
    );
  });
});

test("listFilesTool：跳过 node_modules，返回排序后的相对路径", async () => {
  await withRepo(async (repo) => {
    const result = await listFilesTool({ repoRoot: repo });
    assert.deepEqual(result.files, [
      "src/a.ts",
      "src/b.ts",
      "test/a.test.ts",
    ]);
    assert.equal(result.truncated, false);
  });
});

test("grepTool：返回命中行号与内容，可限制数量", async () => {
  await withRepo(async (repo) => {
    const result = await grepTool({ repoRoot: repo, pattern: "line2" });
    assert.deepEqual(result.matches, [{ path: "src/a.ts", line: 2, text: "line2" }]);

    const limited = await grepTool({ repoRoot: repo, pattern: "line", maxMatches: 2 });
    assert.equal(limited.matches.length, 2);
    assert.equal(limited.truncated, true);
  });
});

test("writeFileTool：replace 唯一匹配时写入", async () => {
  await withRepo(async (repo) => {
    await writeFileTool({
      repoRoot: repo,
      authorizedFiles: ["src/a.ts"],
      stage: "feature",
      edit: { path: "src/a.ts", op: "replace", oldText: "line2", newText: "LINE2", reason: "改" },
    });
    assert.equal(await readFile(join(repo, "src/a.ts"), "utf8"), "line1\nLINE2\nline3\n");
  });
});

test("writeFileTool：0 个匹配 → PATCH_CONFLICT，不做模糊匹配", async () => {
  await withRepo(async (repo) => {
    await assert.rejects(
      () =>
        writeFileTool({
          repoRoot: repo,
          authorizedFiles: ["src/a.ts"],
          stage: "feature",
          edit: { path: "src/a.ts", op: "replace", oldText: "line 2", newText: "x", reason: "改" },
        }),
      (error: unknown) =>
        error instanceof ToolError &&
        error.code === "PATCH_CONFLICT" &&
        Array.isArray(error.details?.candidates),
    );
    assert.equal(await readFile(join(repo, "src/a.ts"), "utf8"), "line1\nline2\nline3\n");
  });
});

test("writeFileTool：多个匹配 → PATCH_CONFLICT，并给出行号候选", async () => {
  await withRepo(async (repo) => {
    await writeFile(join(repo, "src", "dup.ts"), "x\nx\n");
    await assert.rejects(
      () =>
        writeFileTool({
          repoRoot: repo,
          authorizedFiles: ["src/dup.ts"],
          stage: "feature",
          edit: { path: "src/dup.ts", op: "replace", oldText: "x", newText: "y", reason: "改" },
        }),
      (error: unknown) => {
        if (!(error instanceof ToolError) || error.code !== "PATCH_CONFLICT") return false;
        const candidates = error.details?.candidates as Array<{ line: number }>;
        assert.deepEqual(
          candidates.map((c) => c.line),
          [1, 2],
        );
        return true;
      },
    );
    assert.equal(await readFile(join(repo, "src/dup.ts"), "utf8"), "x\nx\n");
  });
});

test("writeFileTool：create 新建文件，delete 删除文件", async () => {
  await withRepo(async (repo) => {
    await writeFileTool({
      repoRoot: repo,
      authorizedFiles: ["src/c.ts"],
      stage: "feature",
      edit: { path: "src/c.ts", op: "create", newText: "export const c = 3;\n", reason: "新" },
    });
    assert.equal(await readFile(join(repo, "src/c.ts"), "utf8"), "export const c = 3;\n");

    await writeFileTool({
      repoRoot: repo,
      authorizedFiles: ["src/c.ts"],
      stage: "feature",
      edit: { path: "src/c.ts", op: "delete", reason: "删" },
    });
    await assert.rejects(() => readFile(join(repo, "src/c.ts"), "utf8"));
  });
});

test("writeFileTool：越权 / 测试文件在 feature 阶段被拒绝，且不落盘", async () => {
  await withRepo(async (repo) => {
    await assert.rejects(
      () =>
        writeFileTool({
          repoRoot: repo,
          authorizedFiles: ["src/a.ts"],
          stage: "feature",
          edit: { path: "src/b.ts", op: "replace", oldText: "2", newText: "3", reason: "越权" },
        }),
      (error: unknown) => error instanceof ToolError && error.code === "TOOL_DENIED",
    );

    await assert.rejects(
      () =>
        writeFileTool({
          repoRoot: repo,
          authorizedFiles: ["test/a.test.ts"],
          stage: "feature",
          edit: { path: "test/a.test.ts", op: "replace", oldText: "test", newText: "x", reason: "改测试" },
        }),
      (error: unknown) => error instanceof ToolError && error.code === "TOOL_DENIED",
    );
    assert.equal(await readFile(join(repo, "test", "a.test.ts"), "utf8"), "// test a\n");
  });
});

test("writeFileTool：append 仅限本 run create 的文件，hash 变了就冲突", async () => {
  await withRepo(async (repo) => {
    const tracking = { created: new Set<string>(), hashes: new Map<string, string>() };
    await writeFileTool({
      repoRoot: repo, authorizedFiles: ["src/new.ts"], stage: "feature", tracking,
      edit: { path: "src/new.ts", op: "create", newText: "a\n", reason: "骨架" },
    });
    await writeFileTool({
      repoRoot: repo, authorizedFiles: ["src/new.ts"], stage: "feature", tracking,
      edit: { path: "src/new.ts", op: "append", newText: "b\n", reason: "第二段" },
    });
    assert.equal(await readFile(join(repo, "src", "new.ts"), "utf8"), "a\nb\n");

    await writeFile(join(repo, "src", "new.ts"), "tampered\n");
    await assert.rejects(
      () =>
        writeFileTool({
          repoRoot: repo, authorizedFiles: ["src/new.ts"], stage: "feature", tracking,
          edit: { path: "src/new.ts", op: "append", newText: "c\n", reason: "第三段" },
        }),
      (error: unknown) => error instanceof ToolError && error.code === "PATCH_CONFLICT",
    );
  });
});

test("writeFileTool：append 未 create 过的文件直接拒绝", async () => {
  await withRepo(async (repo) => {
    const tracking = { created: new Set<string>(), hashes: new Map<string, string>() };
    await assert.rejects(
      () =>
        writeFileTool({
          repoRoot: repo, authorizedFiles: ["src/a.ts"], stage: "feature", tracking,
          edit: { path: "src/a.ts", op: "append", newText: "x", reason: "越权追加" },
        }),
      (error: unknown) =>
        error instanceof ToolError &&
        error.code === "PATCH_CONFLICT" &&
        /replace/.test(error.message),
    );
  });
});

test("writeFileTool：Python 语法错误 → COMPILE_ERROR 并删除新文件", async () => {
  await withRepo(async (repo) => {
    await assert.rejects(
      () =>
        writeFileTool({
          repoRoot: repo, authorizedFiles: ["src/bad.py"], stage: "feature",
          edit: { path: "src/bad.py", op: "create", newText: "def f(:\n", reason: "坏语法" },
        }),
      (error: unknown) => error instanceof ToolError && error.code === "COMPILE_ERROR",
    );
    await assert.rejects(() => readFile(join(repo, "src", "bad.py"), "utf8"));
  });
});

test("writeFileTool：改坏已有 Python 文件 → 回滚原文", async () => {
  await withRepo(async (repo) => {
    await writeFile(join(repo, "src", "ok.py"), "def f():\n    return 1\n");
    await assert.rejects(
      () =>
        writeFileTool({
          repoRoot: repo, authorizedFiles: ["src/ok.py"], stage: "feature",
          edit: {
            path: "src/ok.py", op: "replace",
            oldText: "return 1", newText: "return (", reason: "改坏",
          },
        }),
      (error: unknown) => error instanceof ToolError && error.code === "COMPILE_ERROR",
    );
    assert.equal(await readFile(join(repo, "src", "ok.py"), "utf8"), "def f():\n    return 1\n");
  });
});

test("readFileTool：numbered 输出带行号，默认不带", async () => {
  await withRepo(async (repo) => {
    const plain = await readFileTool({ repoRoot: repo, path: "src/a.ts" });
    assert.equal(plain.content, "line1\nline2\nline3\n");
    const numbered = await readFileTool({ repoRoot: repo, path: "src/a.ts", numbered: true });
    assert.match(numbered.content, /^ {3}1\| line1/);
    assert.match(numbered.content, /^ {3}2\| line2/m);
  });
});

test("writeFileTool：按行替换（lineStart/lineEnd 含首尾）", async () => {
  await withRepo(async (repo) => {
    await writeFileTool({
      repoRoot: repo, authorizedFiles: ["src/a.ts"], stage: "feature",
      edit: { path: "src/a.ts", op: "replace", lineStart: 2, lineEnd: 2, newText: "LINE2", reason: "按行改" },
    });
    assert.equal(await readFile(join(repo, "src", "a.ts"), "utf8"), "line1\nLINE2\nline3\n");
    await assert.rejects(
      () =>
        writeFileTool({
          repoRoot: repo, authorizedFiles: ["src/a.ts"], stage: "feature",
          edit: { path: "src/a.ts", op: "replace", lineStart: 9, lineEnd: 10, newText: "x", reason: "越界" },
        }),
      (error: unknown) => error instanceof ToolError && error.code === "PATCH_CONFLICT",
    );
  });
});

test("writeFileTool：合法 Python 新文件通过 lint", async () => {
  await withRepo(async (repo) => {
    await writeFileTool({
      repoRoot: repo, authorizedFiles: ["src/good.py"], stage: "feature",
      edit: { path: "src/good.py", op: "create", newText: "def f():\n    return 1\n", reason: "合法" },
    });
    assert.match(await readFile(join(repo, "src", "good.py"), "utf8"), /return 1/);
  });
});
