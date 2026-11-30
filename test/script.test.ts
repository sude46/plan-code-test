import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { runScript } from "../src/tools/script.ts";

const exec = promisify(execFile);

async function withRepo(fn: (paths: { repo: string; runDir: string }) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "pct-script-"));
  const repo = join(root, "repo");
  const runDir = join(root, "runs", "r1");
  try {
    await mkdir(join(repo, "scripts"), { recursive: true });
    await mkdir(runDir, { recursive: true });
    await writeFile(join(repo, "scripts", "gen.py"), "print('gen')\n");
    await exec("git", ["init", "-q", "-b", "main"], { cwd: repo });
    await exec("git", ["add", "-A"], { cwd: repo });
    await exec(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base"],
      { cwd: repo },
    );
    await fn({ repo, runDir });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const isolate = async () => true;

test("script：argv 成功执行，输出摘要，网络关闭走注入的隔离", async () => {
  await withRepo(async ({ repo, runDir }) => {
    const result = await runScript({
      repoRoot: repo,
      runDir,
      command: ["python3", "-c", "print('ok')"],
      outputs: [],
      network: true,
      timeoutMs: 10_000,
      canIsolateNetwork: isolate,
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.exitCode, 0);
      assert.match(result.stdoutSummary, /ok/);
      assert.deepEqual(result.changedPaths, []);
    }
  });
});

test("script：清空密钥类环境变量，HOME 指向沙箱", async () => {
  await withRepo(async ({ repo, runDir }) => {
    const result = await runScript({
      repoRoot: repo,
      runDir,
      command: [
        "python3",
        "-c",
        "import os;print(os.environ.get('MY_API_KEY','none'));print(os.environ.get('HOME',''))",
      ],
      outputs: [],
      network: true,
      timeoutMs: 10_000,
      env: { MY_API_KEY: "secret-value" },
      canIsolateNetwork: isolate,
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      const [secret, home] = result.stdoutSummary.trim().split("\n");
      assert.equal(secret, "none");
      assert.ok(home?.includes("sandbox/home"), `HOME 未沙箱化：${home}`);
    }
  });
});

test("script：越界写文件 → output_denied", async () => {
  await withRepo(async ({ repo, runDir }) => {
    const result = await runScript({
      repoRoot: repo,
      runDir,
      command: ["python3", "-c", "open('extra.txt','w').write('x')"],
      outputs: ["data/out.jsonl"],
      network: true,
      timeoutMs: 10_000,
      canIsolateNetwork: isolate,
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.kind, "logic");
      assert.equal(result.reason, "output_denied");
      assert.deepEqual(result.changedPaths, ["extra.txt"]);
    }
  });
});

test("script：写 outputs 内文件成功", async () => {
  await withRepo(async ({ repo, runDir }) => {
    await mkdir(join(repo, "data"), { recursive: true });
    const result = await runScript({
      repoRoot: repo,
      runDir,
      command: ["python3", "-c", "open('data/out.jsonl','w').write('{}')"],
      outputs: ["data/out.jsonl"],
      network: true,
      timeoutMs: 10_000,
      canIsolateNetwork: isolate,
    });
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.changedPaths, ["data/out.jsonl"]);
  });
});

test("script：修改已跟踪文件且路径在 outputs 内 → 成功", async () => {
  await withRepo(async ({ repo, runDir }) => {
    const result = await runScript({
      repoRoot: repo,
      runDir,
      command: ["python3", "-c", "open('scripts/gen.py','a').write('# modified\\n')"],
      outputs: ["scripts/gen.py"],
      network: true,
      timeoutMs: 10_000,
      canIsolateNetwork: isolate,
    });
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.changedPaths, ["scripts/gen.py"]);
  });
});

test("script：outputs 含测试文件直接拒绝", async () => {
  await withRepo(async ({ repo, runDir }) => {
    const result = await runScript({
      repoRoot: repo,
      runDir,
      command: ["python3", "-c", "pass"],
      outputs: ["test/x.test.ts"],
      network: true,
      timeoutMs: 10_000,
      canIsolateNetwork: isolate,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, "invalid_command");
  });
});

test("script：解释器白名单（bash 拒绝）", async () => {
  await withRepo(async ({ repo, runDir }) => {
    const result = await runScript({
      repoRoot: repo,
      runDir,
      command: ["bash", "-c", "echo hi"],
      outputs: [],
      network: true,
      timeoutMs: 10_000,
      canIsolateNetwork: isolate,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, "invalid_command");
  });
});

test("script：超时被杀，按 logic/timeout 返回", async () => {
  await withRepo(async ({ repo, runDir }) => {
    const result = await runScript({
      repoRoot: repo,
      runDir,
      command: ["python3", "-c", "import time;time.sleep(5)"],
      outputs: [],
      network: true,
      timeoutMs: 200,
      canIsolateNetwork: isolate,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, "timeout");
  });
});

test("script：非 0 退出 → exit_nonzero", async () => {
  await withRepo(async ({ repo, runDir }) => {
    const result = await runScript({
      repoRoot: repo,
      runDir,
      command: ["python3", "-c", "raise SystemExit(3)"],
      outputs: [],
      network: true,
      timeoutMs: 10_000,
      canIsolateNetwork: isolate,
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, "exit_nonzero");
      assert.match(result.detail, /3/);
    }
  });
});

test("script：断网不可用 → infra/network_isolation_unavailable", async () => {
  await withRepo(async ({ repo, runDir }) => {
    const result = await runScript({
      repoRoot: repo,
      runDir,
      command: ["python3", "-c", "print('never')"],
      outputs: [],
      network: false,
      timeoutMs: 10_000,
      canIsolateNetwork: async () => false,
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.kind, "infra");
      assert.equal(result.reason, "network_isolation_unavailable");
    }
  });
});

test("script：执行前工作区不干净 → output_denied", async () => {
  await withRepo(async ({ repo, runDir }) => {
    await writeFile(join(repo, "dirty.txt"), "x");
    const result = await runScript({
      repoRoot: repo,
      runDir,
      command: ["python3", "-c", "pass"],
      outputs: [],
      network: true,
      timeoutMs: 10_000,
      canIsolateNetwork: isolate,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, "output_denied");
  });
});

test("script：执行前把脚本快照到 runDir/scripts", async () => {
  await withRepo(async ({ repo, runDir }) => {
    const result = await runScript({
      repoRoot: repo,
      runDir,
      command: ["python3", "scripts/gen.py"],
      outputs: [],
      network: true,
      timeoutMs: 10_000,
      canIsolateNetwork: isolate,
    });
    assert.equal(result.ok, true);
    const snapshot = await readFile(join(runDir, "scripts", "scripts", "gen.py"), "utf8");
    assert.match(snapshot, /print\('gen'\)/);
  });
});
