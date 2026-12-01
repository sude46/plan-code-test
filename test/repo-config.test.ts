import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ConfigError, loadConfig } from "../src/config.ts";
import { initRepoConfig, loadRepoConfig, repoConfigLayer } from "../src/context/repo-config.ts";

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pct-repo-config-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("repo-config：读取 verify/selfCheck/limits", async () => {
  await withDir(async (dir) => {
    await writeFile(
      join(dir, ".pct.json"),
      JSON.stringify({
        verify: "npm test",
        selfCheck: "npx tsc --noEmit",
        limits: { maxSteps: 10, maxModelCalls: 150 },
      }),
    );
    const config = await loadRepoConfig(dir);
    assert.deepEqual(config, {
      verify: "npm test",
      selfCheck: "npx tsc --noEmit",
      limits: { maxSteps: 10, maxModelCalls: 150 },
    });
    const layer = repoConfigLayer(config!);
    assert.deepEqual(layer, {
      verify: { command: "npm test" },
      limits: { maxSteps: 10, maxModelCalls: 150, selfCheckCommand: "npx tsc --noEmit" },
    });
  });
});

test("repo-config：不允许模型/密钥字段", async () => {
  await withDir(async (dir) => {
    await writeFile(
      join(dir, ".pct.json"),
      JSON.stringify({ verify: "npm test", models: { coder: { model: "x" } } }),
    );
    await assert.rejects(
      () => loadRepoConfig(dir),
      (error: unknown) => error instanceof ConfigError && error.code === "REPO_CONFIG_INVALID",
    );
  });
});

test("repo-config：没有文件时返回 undefined", async () => {
  await withDir(async (dir) => {
    assert.equal(await loadRepoConfig(dir), undefined);
  });
});

test("repo-config：init 写入 .pct.json", async () => {
  await withDir(async (dir) => {
    const path = await initRepoConfig({
      repoPath: dir,
      verify: "npm test",
      selfCheck: "npx tsc --noEmit",
    });
    assert.equal(path, join(dir, ".pct.json"));
    assert.deepEqual(await loadRepoConfig(dir), {
      verify: "npm test",
      selfCheck: "npx tsc --noEmit",
    });
  });
});

test("repo-config：init 已存在时拒绝，--force 覆盖", async () => {
  await withDir(async (dir) => {
    await initRepoConfig({ repoPath: dir, verify: "npm test" });
    await assert.rejects(
      () => initRepoConfig({ repoPath: dir, verify: "npm run other" }),
      (error: unknown) => error instanceof ConfigError && error.code === "REPO_CONFIG_EXISTS",
    );
    await initRepoConfig({ repoPath: dir, verify: "npm run other", force: true });
    assert.deepEqual(await loadRepoConfig(dir), { verify: "npm run other" });
  });
});

test("repo-config：作为最低优先级层合并进 loadConfig", async () => {
  await withDir(async (dir) => {
    const config = await loadConfig({
      cwd: dir,
      env: {},
      repoConfig: { verify: { command: "npm test" }, limits: { maxSteps: 10 } },
    });
    assert.equal(config.verify.command, "npm test");
    assert.equal(config.limits.maxSteps, 10);
  });
});

test("repo-config：仓库配置覆盖项目配置，环境变量再覆盖仓库", async () => {
  await withDir(async (dir) => {
    await writeFile(
      join(dir, "plan-code-test.config.json"),
      JSON.stringify({ verify: { command: "file-test" } }),
    );
    const config = await loadConfig({
      cwd: dir,
      env: {},
      repoConfig: { verify: { command: "repo-test" } },
    });
    assert.equal(config.verify.command, "repo-test");

    const envConfig = await loadConfig({
      cwd: dir,
      env: { PCT_VERIFY_COMMAND: "env-test" },
      repoConfig: { verify: { command: "repo-test" } },
    });
    assert.equal(envConfig.verify.command, "env-test");
  });
});
