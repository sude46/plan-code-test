import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ConfigError,
  describeConfig,
  loadConfig,
  missingApiKeyEnv,
  resolveApiKey,
  type Config,
} from "../src/config.ts";

async function withTmp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pct-config-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const baseConfig = {
  models: {
    planner: { baseURL: "https://example.test/v1", model: "p-model", apiKeyEnv: "P_KEY" },
    coder: { baseURL: "https://example.test/v1", model: "c-model", apiKeyEnv: "C_KEY" },
    tester: { model: null },
  },
  limits: {
    maxAttemptsPerStep: 2,
    maxReplans: 1,
    budgetTokens: 32000,
    maxSteps: 8,
    timeoutMs: 600000,
  },
  verify: { command: "npm test", timeoutMs: 120000 },
  runsDir: "runs",
};

async function writeJson(dir: string, name: string, value: unknown): Promise<void> {
  await writeFile(join(dir, name), JSON.stringify(value, null, 2), "utf8");
}

test("配置：读取 config 文件", async () => {
  await withTmp(async (dir) => {
    await writeJson(dir, "plan-code-test.config.json", baseConfig);
    const config = await loadConfig({ cwd: dir, env: {} });
    assert.equal(config.models.planner.model, "p-model");
    assert.equal(config.verify.command, "npm test");
  });
});

test("配置：local 覆盖 config，env 覆盖 local，CLI 覆盖 env", async () => {
  await withTmp(async (dir) => {
    await writeJson(dir, "plan-code-test.config.json", baseConfig);
    await writeJson(dir, "plan-code-test.config.local.json", {
      models: { coder: { model: "from-local" } },
      limits: { maxSteps: 5 },
    });

    const afterLocal = await loadConfig({ cwd: dir, env: {} });
    assert.equal(afterLocal.models.coder.model, "from-local");
    assert.equal(afterLocal.limits.maxSteps, 5);
    // 深合并：没被覆盖的字段保留
    assert.equal(afterLocal.models.planner.model, "p-model");
    assert.equal(afterLocal.limits.maxAttemptsPerStep, 2);

    const afterEnv = await loadConfig({
      cwd: dir,
      env: { PCT_MODEL_CODER: "from-env", PCT_BUDGET_TOKENS: "1000" },
    });
    assert.equal(afterEnv.models.coder.model, "from-env");
    assert.equal(afterEnv.limits.budgetTokens, 1000);

    const afterCli = await loadConfig({
      cwd: dir,
      env: { PCT_MODEL_CODER: "from-env" },
      models: { coder: "from-cli" },
    });
    assert.equal(afterCli.models.coder.model, "from-cli");
  });
});

test("配置：--config 指定文件优先级高于 PCT_CONFIG 与默认路径", async () => {
  await withTmp(async (dir) => {
    await writeJson(dir, "plan-code-test.config.json", baseConfig);
    await writeJson(dir, "custom.json", { ...baseConfig, runsDir: "custom-runs" });

    const config = await loadConfig({ cwd: dir, env: { PCT_CONFIG: "ignored.json" }, configPath: "custom.json" });
    assert.equal(config.runsDir, "custom-runs");

    const viaEnv = await loadConfig({ cwd: dir, env: { PCT_CONFIG: "custom.json" } });
    assert.equal(viaEnv.runsDir, "custom-runs");
  });
});

test("配置：缺失 verify.command 直接失败", async () => {
  await withTmp(async (dir) => {
    const { verify, ...withoutVerify } = baseConfig;
    await writeJson(dir, "plan-code-test.config.json", withoutVerify);
    await assert.rejects(
      () => loadConfig({ cwd: dir, env: {} }),
      (err: unknown) => err instanceof ConfigError && /verify\.command/.test(err.message),
      "verify.command 缺失时必须报 ConfigError",
    );
  });
});

test("配置：未知字段 / 未知角色直接失败", async () => {
  await withTmp(async (dir) => {
    await writeJson(dir, "plan-code-test.config.json", { ...baseConfig, extra: 1 });
    await assert.rejects(
      () => loadConfig({ cwd: dir, env: {} }),
      (err: unknown) => err instanceof ConfigError,
      "顶层未知字段应被拒绝",
    );

    await writeJson(dir, "plan-code-test.config.json", {
      ...baseConfig,
      models: { ...baseConfig.models, reviewer: { model: "x" } },
    });
    await assert.rejects(
      () => loadConfig({ cwd: dir, env: {} }),
      (err: unknown) => err instanceof ConfigError,
      "未定义角色应被拒绝",
    );
  });
});

test("配置：密钥字段 apiKey 不允许写进配置（strict）", async () => {
  await withTmp(async (dir) => {
    await writeJson(dir, "plan-code-test.config.json", {
      ...baseConfig,
      models: {
        ...baseConfig.models,
        coder: { ...baseConfig.models.coder, apiKey: "sk-should-not-be-here" },
      },
    });
    await assert.rejects(
      () => loadConfig({ cwd: dir, env: {} }),
      (err: unknown) => err instanceof ConfigError,
      "配置里写 apiKey 必须失败",
    );
  });
});

test("配置：非法 JSON 报 ConfigError 并带文件路径", async () => {
  await withTmp(async (dir) => {
    await writeFile(join(dir, "plan-code-test.config.json"), "{ not json", "utf8");
    await assert.rejects(
      () => loadConfig({ cwd: dir, env: {} }),
      (err: unknown) =>
        err instanceof ConfigError && /plan-code-test\.config\.json/.test(err.message),
      "坏 JSON 必须指出是哪个文件",
    );
  });
});

test("配置：model 为 null 表示该角色不调模型", async () => {
  await withTmp(async (dir) => {
    await writeJson(dir, "plan-code-test.config.json", baseConfig);
    const config = await loadConfig({ cwd: dir, env: {} });
    assert.equal(config.models.tester.model, null);
    assert.equal(describeConfig(config), "planner=p-model/think coder=c-model/nothink tester=off");
  });
});

test("配置：数字型 env 覆盖会被解析，非法数字失败", async () => {
  await withTmp(async (dir) => {
    await writeJson(dir, "plan-code-test.config.json", baseConfig);

    const config = await loadConfig({
      cwd: dir,
      env: { PCT_MAX_ATTEMPTS_PER_STEP: "4", PCT_VERIFY_TIMEOUT_MS: "5000" },
    });
    assert.equal(config.limits.maxAttemptsPerStep, 4);
    assert.equal(config.verify.timeoutMs, 5000);

    await assert.rejects(
      () => loadConfig({ cwd: dir, env: { PCT_BUDGET_TOKENS: "abc" } }),
      (err: unknown) => err instanceof ConfigError && /PCT_BUDGET_TOKENS/.test(err.message),
      "非法数字必须报错并指出变量名",
    );
  });
});

test("配置：缺省值来自文档 §9（只覆盖 verify 时应得到默认限额）", async () => {
  await withTmp(async (dir) => {
    await writeJson(dir, "plan-code-test.config.json", {
      verify: { command: "pytest -q" },
    });
    const config = await loadConfig({ cwd: dir, env: {} });
    assert.deepEqual(config.limits, {
      maxAttemptsPerStep: 2,
      maxReplans: 1,
      budgetTokens: 32000,
      maxSteps: 8,
      timeoutMs: 600000,
      maxEditCharsPerCall: 8000,
      maxModelCalls: 120,
      maxCostPerRun: 5,
      maxSelfChecks: 2,
      selfCheckTimeoutMs: 180000,
    });
    assert.equal(config.verify.timeoutMs, 120000);
    assert.equal(config.runsDir, "runs");
    assert.equal(config.models.planner.model, "deepseek-v4-pro");
    assert.equal(config.models.coder.model, "deepseek-flash");
    assert.equal(config.models.tester.model, null);
    assert.deepEqual(config.models.coder, {
      baseURL: "https://api.deepseek.com",
      model: "deepseek-flash",
      thinking: false,
      temperature: 0.2,
      tools: true,
    });
    assert.equal(config.models.planner.thinking, true);
    assert.equal(config.models.planner.reasoningEffort, "high");
    assert.equal(config.models.planner.tools, false);
    assert.equal(config.selfCheck, true);
  });
});

test("配置：密钥只从 env 解析，model 为 null 时不解析", async () => {
  await withTmp(async (dir) => {
    await writeJson(dir, "plan-code-test.config.json", baseConfig);
    const config = await loadConfig({ cwd: dir, env: { C_KEY: "secret-value" } });
    assert.equal(await resolveApiKey(config, "coder", { C_KEY: "secret-value" }), "secret-value");
    assert.equal(await resolveApiKey(config, "coder", {}), undefined);
    assert.equal(await resolveApiKey(config, "tester", { C_KEY: "secret-value" }), undefined);
    // 配置对象本身不包含密钥
    assert.equal(JSON.stringify(config).includes("secret-value"), false);
  });
});

test("配置：apiKeyEnv 必须是合法的环境变量名", async () => {
  await withTmp(async (dir) => {
    await writeJson(dir, "plan-code-test.config.json", {
      ...baseConfig,
      models: {
        ...baseConfig.models,
        coder: { ...baseConfig.models.coder, apiKeyEnv: "not a var!" },
      },
    });
    await assert.rejects(
      () => loadConfig({ cwd: dir, env: {} }),
      (err: unknown) => err instanceof ConfigError,
      "非法环境变量名应被拒绝",
    );
  });
});

test("配置：默认配置缺失时走零配置（只需要 verify.command）", async () => {
  await withTmp(async (dir) => {
    await assert.rejects(
      () => loadConfig({ cwd: dir, env: {} }),
      (err: unknown) => err instanceof ConfigError && /verify\.command/.test(err.message),
      "没有配置时落到默认值，但验收命令必须显式或自动探测",
    );
    const config = await loadConfig({ cwd: dir, env: { PCT_VERIFY_COMMAND: "npm test" } });
    assert.equal(config.verify.command, "npm test");
  });
});

test("配置：显式 --config 指向的文件不存在时报错", async () => {
  await withTmp(async (dir) => {
    await assert.rejects(
      () => loadConfig({ cwd: dir, env: {}, configPath: "nope.json" }),
      (err: unknown) => err instanceof ConfigError && /找不到配置文件/.test(err.message),
    );
  });
});

test("配置：返回的 Config 已通过 schema，类型可用", async () => {
  await withTmp(async (dir) => {
    await writeJson(dir, "plan-code-test.config.json", baseConfig);
    const config: Config = await loadConfig({ cwd: dir, env: {} });
    assert.ok(config.models.planner);
  });
});

test("配置：仓库自带的 plan-code-test.config.json 必须能加载（防止文档与实现漂移）", async () => {
  const repoRoot = join(import.meta.dirname, "..");
  const config = await loadConfig({ cwd: repoRoot, env: {} });
  assert.equal(config.models.tester.model, null);
  assert.equal(config.verify.command, "npm test");
  assert.equal(config.limits.budgetTokens, 32000);
  assert.deepEqual(missingApiKeyEnv(config, {}), ["DEEPSEEK_API_KEY"]);
});

test("配置：apiKeyFile 600 可读，权限过宽拒绝启动", async () => {
  await withTmp(async (dir) => {
    const keyPath = join(dir, "key.txt");
    await writeFile(keyPath, "file-secret\n", "utf8");
    await chmod(keyPath, 0o600);
    await writeJson(dir, "plan-code-test.config.json", {
      ...baseConfig,
      models: { ...baseConfig.models, coder: { model: "c-model", apiKeyFile: keyPath } },
    });

    const config = await loadConfig({ cwd: dir, env: {} });
    assert.equal(await resolveApiKey(config, "coder", {}), "file-secret");

    await chmod(keyPath, 0o644);
    await assert.rejects(
      () => loadConfig({ cwd: dir, env: {} }),
      (err: unknown) => err instanceof ConfigError && err.code === "KEY_PERMISSION_TOO_OPEN",
      "group/other 可读必须拒绝",
    );
  });
});

test("配置：apiKeyFile 必须绝对路径，且与 apiKeyEnv 互斥", async () => {
  await withTmp(async (dir) => {
    await writeJson(dir, "plan-code-test.config.json", {
      ...baseConfig,
      models: { ...baseConfig.models, coder: { model: "c-model", apiKeyFile: "relative.key" } },
    });
    await assert.rejects(
      () => loadConfig({ cwd: dir, env: {} }),
      (err: unknown) => err instanceof ConfigError && /绝对路径/.test(err.message),
    );

    await writeJson(dir, "plan-code-test.config.json", {
      ...baseConfig,
      models: {
        ...baseConfig.models,
        coder: { model: "c-model", apiKeyEnv: "C_KEY", apiKeyFile: "/tmp/x.key" },
      },
    });
    await assert.rejects(
      () => loadConfig({ cwd: dir, env: {} }),
      (err: unknown) => err instanceof ConfigError && /二选一/.test(err.message),
    );
  });
});

test("配置：selfCheck 默认 true，可用 env 关闭；thinking/tools 可被 env 覆盖", async () => {
  await withTmp(async (dir) => {
    await writeJson(dir, "plan-code-test.config.json", baseConfig);

    const config = await loadConfig({
      cwd: dir,
      env: { PCT_SELF_CHECK: "false", PCT_THINKING_CODER: "true", PCT_TOOLS_PLANNER: "true" },
    });
    assert.equal(config.selfCheck, false);
    assert.equal(config.models.coder.thinking, true);
    assert.equal(config.models.planner.tools, true);

    await assert.rejects(
      () => loadConfig({ cwd: dir, env: { PCT_SELF_CHECK: "maybe" } }),
      (err: unknown) => err instanceof ConfigError && /PCT_SELF_CHECK/.test(err.message),
    );
  });
});
