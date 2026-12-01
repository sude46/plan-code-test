import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { detectSelfCheckCommand, detectVerifyCommand } from "../src/context/verify.ts";

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pct-verify-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("detectVerifyCommand：package.json scripts.test", async () => {
  await withDir(async (dir) => {
    await writeFile(join(dir, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
    assert.equal(await detectVerifyCommand(dir), "npm test");
  });
});

test("detectVerifyCommand：Makefile test 目标", async () => {
  await withDir(async (dir) => {
    await writeFile(join(dir, "Makefile"), "test:\n\tpytest -q\n");
    assert.equal(await detectVerifyCommand(dir), "make test");
  });
});

test("detectVerifyCommand：pom.xml 与 pyproject", async () => {
  await withDir(async (dir) => {
    await writeFile(join(dir, "pom.xml"), "<project/>");
    assert.equal(await detectVerifyCommand(dir), "mvn -q test");
  });
  await withDir(async (dir) => {
    await writeFile(join(dir, "pyproject.toml"), "[tool.pytest]");
    assert.equal(await detectVerifyCommand(dir), "pytest -q");
  });
});

test("detectVerifyCommand：都没有时返回 undefined", async () => {
  await withDir(async (dir) => {
    assert.equal(await detectVerifyCommand(dir), undefined);
  });
});

test("detectSelfCheckCommand：Go 用编译测试的轻量命令", async () => {
  await withDir(async (dir) => {
    await writeFile(join(dir, "go.mod"), "module example.com/x\n\ngo 1.22\n");
    assert.equal(await detectSelfCheckCommand(dir), "go test -run '^$' ./...");
  });
});

test("detectSelfCheckCommand：Java / TS / Python", async () => {
  await withDir(async (dir) => {
    await writeFile(join(dir, "pom.xml"), "<project/>");
    assert.equal(await detectSelfCheckCommand(dir), "mvn -q test-compile");
  });
  await withDir(async (dir) => {
    await writeFile(join(dir, "tsconfig.json"), "{}");
    assert.equal(await detectSelfCheckCommand(dir), "npx tsc --noEmit");
  });
  await withDir(async (dir) => {
    await writeFile(join(dir, "pyproject.toml"), "[project]");
    assert.equal(await detectSelfCheckCommand(dir), "python3 -m compileall -q .");
  });
  await withDir(async (dir) => {
    await mkdir(join(dir, "backend"), { recursive: true });
    await writeFile(join(dir, "backend", "pyproject.toml"), "[project]");
    assert.equal(
      await detectSelfCheckCommand(dir),
      "cd backend && python3 -m compileall -q .",
    );
  });
});
