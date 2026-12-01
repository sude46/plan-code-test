import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runCommandTool, ToolError } from "../src/tools/exec.ts";

async function withTmp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pct-exec-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("exec：只允许白名单里的验收命令（完全匹配）", async () => {
  await withTmp(async (dir) => {
    await assert.rejects(
      () =>
        runCommandTool({
          cwd: dir,
          command: "rm -rf /",
          allowedCommands: ["npm test"],
          timeoutMs: 1000,
        }),
      (error: unknown) => error instanceof ToolError && error.code === "TOOL_DENIED",
    );
  });
});

test("exec：通过的命令返回 VerifyResult，passed 与 exitCode 一致", async () => {
  await withTmp(async (dir) => {
    const result = await runCommandTool({
      cwd: dir,
      command: "node -e \"console.log('ok')\"",
      allowedCommands: ["node -e \"console.log('ok')\""],
      timeoutMs: 5000,
    });
    assert.equal(result.passed, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.command, "node -e \"console.log('ok')\"");
    assert.ok(result.durationMs >= 0);
    assert.deepEqual(result.failures, []);
  });
});

test("exec：失败命令保留退出码", async () => {
  await withTmp(async (dir) => {
    const result = await runCommandTool({
      cwd: dir,
      command: "node -e \"process.exit(3)\"",
      allowedCommands: ["node -e \"process.exit(3)\""],
      timeoutMs: 5000,
    });
    assert.equal(result.passed, false);
    assert.equal(result.exitCode, 3);
  });
});

test("exec：超时被终止，不会挂住", async () => {
  await withTmp(async (dir) => {
    const started = Date.now();
    const result = await runCommandTool({
      cwd: dir,
      command: "node -e \"setTimeout(() => {}, 10000)\"",
      allowedCommands: ["node -e \"setTimeout(() => {}, 10000)\""],
      timeoutMs: 300,
    });
    const elapsed = Date.now() - started;
    assert.equal(result.passed, false);
    assert.notEqual(result.exitCode, 0);
    assert.ok(elapsed < 5000, `应在超时附近返回，实际 ${elapsed}ms`);
  });
});

test("exec：长输出保留头部的 import/collection 错误", async () => {
  await withTmp(async (dir) => {
    const script =
      "node -e \"console.log('ImportError: boom'); console.log('w'.repeat(5000)); process.exit(1)\"";
    const result = await runCommandTool({
      cwd: dir,
      command: script,
      allowedCommands: [script],
      timeoutMs: 5000,
    });
    assert.match(result.output ?? "", /ImportError: boom/);
    assert.ok((result.output?.length ?? 0) <= 3200, "输出应保留头尾而不是只留尾部");
  });
});

test("exec：解析 node:test 的失败用例名", async () => {
  await withTmp(async (dir) => {
    const script =
      "node -e \"console.log('✖ add handles overflow (1ms)'); process.exit(1)\"";
    const result = await runCommandTool({
      cwd: dir,
      command: script,
      allowedCommands: [script],
      timeoutMs: 5000,
    });
    assert.deepEqual(result.failures.map((f) => f.test), ["add handles overflow"]);
    assert.equal(result.passed, false);
  });
});

test("exec：解析 pytest 的 FAILED 行", async () => {
  const { parseFailures } = await import("../src/tools/exec.ts");
  const out = [
    "FAILED tests/test_x.py::test_parse - AssertionError: assert 1 == 2",
    "E   assert 1 == 2",
  ].join("\n");
  const failures = parseFailures(out);
  assert.equal(failures[0]?.test, "tests/test_x.py::test_parse");
  assert.match(failures[0]?.message ?? "", /assert 1 == 2/);
});

test("exec：解析 Maven 的失败行", async () => {
  const { parseFailures } = await import("../src/tools/exec.ts");
  const out = "[ERROR]   FollowTest.followRepeat:108 10 分钟内不应重复 ==> expected: <1> but was: <2>";
  const failures = parseFailures(out);
  assert.equal(failures[0]?.test, "FollowTest.followRepeat:108");
  assert.match(failures[0]?.message ?? "", /expected: <1> but was: <2>/);
});
