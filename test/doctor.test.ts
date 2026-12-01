import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { runDoctor, type DoctorCheck } from "../src/context/doctor.ts";

const exec = promisify(execFile);
const gitEnv = {
  GIT_AUTHOR_NAME: "tester",
  GIT_AUTHOR_EMAIL: "t@example.test",
  GIT_COMMITTER_NAME: "tester",
  GIT_COMMITTER_EMAIL: "t@example.test",
  GIT_CONFIG_NOSYSTEM: "1",
  HOME: "/tmp",
};

async function git(cwd: string, ...args: string[]): Promise<void> {
  await exec("git", args, { cwd, env: { ...process.env, ...gitEnv } });
}

async function withRepo(
  fn: (paths: { repo: string; root: string }) => Promise<void>,
  options: { packageJson?: boolean } = {},
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "pct-doctor-"));
  const repo = join(root, "repo");
  try {
    await mkdir(repo, { recursive: true });
    await writeFile(join(repo, "README.md"), "# repo\n");
    if (options.packageJson !== false) {
      await writeFile(
        join(repo, "package.json"),
        JSON.stringify({ scripts: { test: "node --test" } }),
      );
    }
    await git(repo, "init", "-b", "main");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-m", "baseline");
    await fn({ repo, root });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function check(checks: DoctorCheck[], name: string): DoctorCheck | undefined {
  return checks.find((item) => item.name === name);
}

test("doctor：干净仓库 + verify + key 全绿", async () => {
  await withRepo(async ({ repo, root }) => {
    const checks = await runDoctor({
      repoPath: repo,
      env: { DEEPSEEK_API_KEY: "x" },
      runsDir: join(root, "runs"),
    });
    assert.ok(!checks.some((item) => item.level === "error"), JSON.stringify(checks));
    assert.equal(check(checks, "verify")?.level, "ok");
    assert.equal(check(checks, "api key")?.level, "ok");
  });
});

test("doctor：脏工作区报 error", async () => {
  await withRepo(async ({ repo, root }) => {
    await writeFile(join(repo, "dirty.txt"), "dirty\n");
    const checks = await runDoctor({
      repoPath: repo,
      env: { DEEPSEEK_API_KEY: "x" },
      runsDir: join(root, "runs"),
    });
    assert.equal(check(checks, "worktree")?.level, "error");
  });
});

test("doctor：非法 .pct.json 报 error", async () => {
  await withRepo(async ({ repo, root }) => {
    await writeFile(join(repo, ".pct.json"), JSON.stringify({ models: {} }));
    const checks = await runDoctor({
      repoPath: repo,
      env: { DEEPSEEK_API_KEY: "x" },
      runsDir: join(root, "runs"),
    });
    assert.equal(check(checks, ".pct.json")?.level, "error");
  });
});

test("doctor：没有验收命令报 error", async () => {
  await withRepo(
    async ({ repo, root }) => {
      const checks = await runDoctor({
        repoPath: repo,
        env: { DEEPSEEK_API_KEY: "x" },
        runsDir: join(root, "runs"),
      });
      assert.equal(check(checks, "verify")?.level, "error");
    },
    { packageJson: false },
  );
});

test("doctor：没有 API key 只 warn", async () => {
  await withRepo(async ({ repo, root }) => {
    const checks = await runDoctor({
      repoPath: repo,
      env: {},
      runsDir: join(root, "runs"),
    });
    assert.equal(check(checks, "api key")?.level, "warn");
    assert.ok(!checks.some((item) => item.level === "error"), JSON.stringify(checks));
  });
});
