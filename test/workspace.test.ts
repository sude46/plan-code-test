import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  WorkspaceError,
  commitAll,
  diffNameOnly,
  diffRange,
  diffSince,
  diffStat,
  prepareWorkspace,
  resetHard,
  rootCommit,
} from "../src/graph/workspace.ts";

const exec = promisify(execFile);

const gitEnv = {
  GIT_AUTHOR_NAME: "tester",
  GIT_AUTHOR_EMAIL: "t@example.test",
  GIT_COMMITTER_NAME: "tester",
  GIT_COMMITTER_EMAIL: "t@example.test",
  GIT_CONFIG_NOSYSTEM: "1",
  HOME: "/tmp",
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, env: { ...process.env, ...gitEnv } });
  return stdout.trim();
}

async function withRepo(fn: (repo: string, root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "pct-ws-"));
  const repo = join(root, "repo");
  try {
    await mkdir(join(repo, "src"), { recursive: true });
    await mkdir(join(repo, "test"), { recursive: true });
    await writeFile(join(repo, "src", "a.ts"), "export const a = 1;\n");
    await writeFile(join(repo, "test", "a.test.ts"), "// test\n");
    await writeFile(join(repo, "package.json"), "{}\n");
    await git(repo, "init", "-b", "main");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-m", "baseline");
    await fn(repo, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("diffRange / diffNameOnly / diffStat：导出基线与变化", async () => {
  await withRepo(async (repo) => {
    const baseline = await rootCommit(repo);
    await writeFile(join(repo, "src", "a.ts"), "export const a = 2;\n");
    await commitAll(repo, "change a");
    const patch = await diffRange(repo, baseline);
    assert.match(patch, /export const a = 1/u);
    assert.match(patch, /export const a = 2/u);
    assert.deepEqual(await diffNameOnly(repo, baseline), ["src/a.ts"]);
    assert.match(await diffStat(repo, baseline), /src\/a\.ts/u);
  });
});

test("prepareWorkspace：isolated 模式克隆到 runs/<id>/work，原仓库不受影响", async () => {
  await withRepo(async (repo, root) => {
    const workspace = await prepareWorkspace({
      repoPath: repo,
      runsDir: join(root, "runs"),
      runId: "run-1",
      mode: "isolated",
    });
    assert.equal(workspace.workPath, join(root, "runs", "run-1", "work"));
    assert.equal(workspace.mode, "isolated");
    assert.match(workspace.baselineSha, /^[0-9a-f]{40}$/);
    assert.equal(await readFile(join(workspace.workPath, "src", "a.ts"), "utf8"), "export const a = 1;\n");

    await writeFile(join(workspace.workPath, "src", "a.ts"), "changed\n");
    assert.equal(await readFile(join(repo, "src", "a.ts"), "utf8"), "export const a = 1;\n");
  });
});

test("prepareWorkspace：工作区不干净直接拒绝，不自动 stash", async () => {
  await withRepo(async (repo, root) => {
    await writeFile(join(repo, "src", "a.ts"), "dirty\n");
    await assert.rejects(
      () =>
        prepareWorkspace({
          repoPath: repo,
          runsDir: join(root, "runs"),
          runId: "run-1",
          mode: "isolated",
        }),
      (error: unknown) => error instanceof WorkspaceError && error.code === "DIRTY_WORKTREE",
    );
    assert.equal(await readFile(join(repo, "src", "a.ts"), "utf8"), "dirty\n");
  });
});

test("prepareWorkspace：非 git 仓库拒绝", async () => {
  const root = await mkdtemp(join(tmpdir(), "pct-nogit-"));
  try {
    await assert.rejects(
      () => prepareWorkspace({ repoPath: root, runsDir: join(root, "runs"), runId: "r", mode: "isolated" }),
      (error: unknown) => error instanceof WorkspaceError && error.code === "NOT_A_GIT_REPO",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("prepareWorkspace：branch 模式新建 pct/<runId> 分支，不改基线提交", async () => {
  await withRepo(async (repo, root) => {
    const before = await git(repo, "rev-parse", "HEAD");
    const workspace = await prepareWorkspace({
      repoPath: repo,
      runsDir: join(root, "runs"),
      runId: "run-9",
      mode: "branch",
    });
    assert.equal(workspace.workPath, repo);
    assert.equal(await git(repo, "branch", "--show-current"), "pct/run-9");
    assert.equal(await git(repo, "rev-parse", "HEAD"), before);
  });
});

test("commitAll / resetHard / diffSince：失败回滚到尝试基线", async () => {
  await withRepo(async (repo, root) => {
    const workspace = await prepareWorkspace({
      repoPath: repo,
      runsDir: join(root, "runs"),
      runId: "run-2",
      mode: "isolated",
    });
    const attemptBase = await commitAll(workspace.workPath, "attempt: step-1 try-1");
    assert.match(attemptBase, /^[0-9a-f]{40}$/);

    await writeFile(join(workspace.workPath, "src", "a.ts"), "broken\n");
    await commitAll(workspace.workPath, "attempt: step-1 try-1 edits");
    const diff = await diffSince(workspace.workPath, attemptBase);
    assert.match(diff, /broken/);

    await resetHard(workspace.workPath, attemptBase);
    assert.equal(await readFile(join(workspace.workPath, "src", "a.ts"), "utf8"), "export const a = 1;\n");
  });
});

test("commitAll：没有改动时不产生空提交", async () => {
  await withRepo(async (repo, root) => {
    const workspace = await prepareWorkspace({
      repoPath: repo,
      runsDir: join(root, "runs"),
      runId: "run-3",
      mode: "isolated",
    });
    const head = await git(workspace.workPath, "rev-parse", "HEAD");
    const sha = await commitAll(workspace.workPath, "noop");
    assert.equal(sha, head);
  });
});
