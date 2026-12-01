/**
 * 模型与限额配置（docs/02-design.md §9）
 *
 * - 优先级：CLI 参数 > 环境变量 > local config > config > 默认值
 * - 密钥不进配置：只允许 apiKeyEnv（变量名）或 apiKeyFile（仓库外绝对路径），二选一
 * - 配置用 zod 校验，启动即失败（坏配置绝不进入 run）
 */
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";

export const CONFIG_FILE = "plan-code-test.config.json";
export const LOCAL_CONFIG_FILE = "plan-code-test.config.local.json";

export const ROLES = ["planner", "coder", "tester"] as const;

export type Role = (typeof ROLES)[number];

const envVarName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "apiKeyEnv 必须是合法的环境变量名");

const modelSchema = z
  .strictObject({
    baseURL: z.string().url("baseURL 必须是合法 URL").optional(),
    /** null 表示该角色不调模型（§9.2 规则 3）。 */
    model: z.string().min(1, "model 不能为空字符串，不调模型请写 null").nullable(),
    apiKeyEnv: envVarName.optional(),
    apiKeyFile: z
      .string()
      .min(1)
      .refine((path) => isAbsolute(path), "apiKeyFile 必须是绝对路径")
      .optional(),
    temperature: z.number().min(0).max(2).optional(),
    /** 配置层是布尔；适配器负责转成 API 的 {"type":"enabled"|"disabled"}。 */
    thinking: z.boolean().optional(),
    reasoningEffort: z.enum(["minimal", "low", "medium", "high"]).optional(),
    /** coder 阶段 1 是否给只读工具。 */
    tools: z.boolean().optional(),
  })
  .superRefine((model, ctx) => {
    if (model.tools === true && model.model === null) {
      ctx.addIssue({ code: "custom", message: "model 为 null 时不能开 tools", path: ["tools"] });
    }
  });

const modelsSchema = z.strictObject({
  planner: modelSchema,
  coder: modelSchema,
  tester: modelSchema,
});

const limitsSchema = z.strictObject({
  maxAttemptsPerStep: z.number().int().positive(),
  maxReplans: z.number().int().nonnegative(),
  budgetTokens: z.number().int().positive(),
  maxSteps: z.number().int().positive(),
  timeoutMs: z.number().int().positive(),
  maxEditCharsPerCall: z.number().int().positive(),
  maxModelCalls: z.number().int().positive(),
  maxCostPerRun: z.number().positive(),
  /** 自检命令；不配则退回“一次交补丁”。 */
  selfCheckCommand: z.string().min(1).optional(),
  selfCheckTimeoutMs: z.number().int().positive().optional(),
  maxSelfChecks: z.number().int().nonnegative(),
});

const verifySchema = z.strictObject({
  command: z.string().min(1, "verify.command 不能为空（验收命令必须显式配置）"),
  timeoutMs: z.number().int().positive(),
});

const configSchema = z.strictObject({
  models: modelsSchema,
  limits: limitsSchema,
  verify: verifySchema,
  runsDir: z.string().min(1, "runsDir 不能为空"),
  selfCheck: z.boolean(),
});

export type ModelConfig = z.infer<typeof modelSchema>;
export type Limits = z.infer<typeof limitsSchema>;
export type VerifyConfig = z.infer<typeof verifySchema>;
export type Config = z.infer<typeof configSchema>;

/** §9.1 默认值；verify.command 没有安全默认值，必须显式配置。 */
const DEFAULTS: Record<string, unknown> = {
  models: {
    planner: {
      baseURL: "https://api.deepseek.com",
      model: "deepseek-v4-pro",
      thinking: true,
      reasoningEffort: "high",
      tools: false,
    },
    coder: {
      baseURL: "https://api.deepseek.com",
      model: "deepseek-flash",
      thinking: false,
      temperature: 0.2,
      tools: true,
    },
    tester: { model: null },
  },
  limits: {
    maxAttemptsPerStep: 2,
    maxReplans: 1,
    budgetTokens: 32000,
    maxSteps: 8,
    timeoutMs: 600000,
    maxEditCharsPerCall: 8000,
    maxModelCalls: 120,
    maxCostPerRun: 5,
    maxSelfChecks: 2,
    selfCheckTimeoutMs: 180_000,
  },
  verify: { timeoutMs: 120000 },
  runsDir: "runs",
  selfCheck: true,
};

export class ConfigError extends Error {
  override readonly name = "ConfigError";
  readonly code: string;
  readonly issues: readonly string[];

  constructor(issues: string | readonly string[], code = "CONFIG_INVALID") {
    const list = typeof issues === "string" ? [issues] : [...issues];
    super(list[0] ?? "配置错误");
    this.code = code;
    this.issues = list;
  }
}

export interface LoadConfigOptions {
  /** 配置文件所在目录，默认 process.cwd()。 */
  cwd?: string;
  /** 环境变量来源，默认 process.env。 */
  env?: NodeJS.ProcessEnv;
  /** CLI `--config`，优先级最高，缺文件直接失败。 */
  configPath?: string;
  /** CLI `--model coder=xxx`，值 "off" 表示关闭该角色。 */
  models?: Partial<Record<Role, string>>;
  /** 仓库内 `.pct.json` 转成的覆盖层；低于项目配置/环境/CLI。 */
  repoConfig?: unknown;
}

export async function loadConfig(options: LoadConfigOptions = {}): Promise<Config> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;

  const explicitPath = options.configPath ?? env.PCT_CONFIG;
  const configPath = resolvePath(cwd, explicitPath ?? CONFIG_FILE);

  const fileConfig = await readJsonIfPresent(configPath, explicitPath === undefined ? "default" : "required");
  const localPath = localConfigPath(configPath);
  const localConfig = await readJsonIfPresent(localPath, "optional");

  const envConfig = envOverrides(env);
  const cliConfig = cliOverrides(options.models);

  for (const [label, layer] of [
    ["config", fileConfig],
    ["local config", localConfig],
    ["环境变量", envConfig],
    ["CLI", cliConfig],
  ] as const) {
    assertKeySourceExclusive(layer, label);
  }

  const merged = deepMerge(
    deepMerge(
      deepMerge(deepMerge(deepMerge(DEFAULTS, fileConfig), options.repoConfig), localConfig),
      envConfig,
    ),
    cliConfig,
  );

  const parsed = configSchema.safeParse(merged);
  if (!parsed.success) {
    throw new ConfigError(formatIssues(parsed.error));
  }
  preferKeyFile(parsed.data);
  await validateKeyFiles(parsed.data);
  return parsed.data;
}

/** §9.2 规则 7：启动时打印生效配置（密钥脱敏）。 */
export function describeConfig(config: Config): string {
  return ROLES.map((role) => {
    const model = config.models[role];
    if (model.model === null) return `${role}=off`;
    const mode = model.thinking === false ? "nothink" : "think";
    return `${role}=${model.model}/${mode}`;
  }).join(" ");
}

/** 密钥只在调用时读取，不进配置对象。env 优先于文件。 */
export async function resolveApiKey(
  config: Config,
  role: Role,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const model = config.models[role];
  if (model.model === null) return undefined;
  if (model.apiKeyEnv !== undefined) {
    return env[model.apiKeyEnv];
  }
  if (model.apiKeyFile !== undefined) {
    try {
      return (await readFile(model.apiKeyFile, "utf8")).trim();
    } catch {
      throw new ConfigError(`读不到 apiKeyFile：${model.apiKeyFile}`, "KEY_FILE_UNREADABLE");
    }
  }
  return env.DEEPSEEK_API_KEY;
}

/** 有模型但没有任何密钥来源时返回缺失描述，供启动检查/测试 skip 提示使用。 */
export function missingApiKeyEnv(config: Config, env: NodeJS.ProcessEnv): string[] {
  const missing = new Set<string>();
  for (const role of ROLES) {
    const model = config.models[role];
    if (model.model === null) continue;
    if (model.apiKeyEnv !== undefined) {
      if (!env[model.apiKeyEnv]) missing.add(model.apiKeyEnv);
      continue;
    }
    if (model.apiKeyFile === undefined && !env.DEEPSEEK_API_KEY) {
      missing.add("DEEPSEEK_API_KEY");
    }
  }
  return [...missing];
}

/** 是否所有需要模型的角色都能拿到密钥（含 key 文件）。 */
export async function hasApiKey(
  config: Config,
  role: Role,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const model = config.models[role];
  if (model.model === null) return false;
  if (model.apiKeyEnv !== undefined) return Boolean(env[model.apiKeyEnv]);
  if (model.apiKeyFile !== undefined) {
    try {
      await stat(model.apiKeyFile);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** 同一层里同时出现 apiKeyEnv 与 apiKeyFile 视为配置错误；跨层覆盖时文件优先（D4）。 */
function assertKeySourceExclusive(layer: unknown, label: string): void {
  if (!isPlainObject(layer) || !isPlainObject(layer.models)) return;
  for (const role of ROLES) {
    const model = layer.models[role];
    if (isPlainObject(model) && model.apiKeyEnv !== undefined && model.apiKeyFile !== undefined) {
      throw new ConfigError(`${label}: models.${role} 的 apiKeyEnv 与 apiKeyFile 只能二选一`);
    }
  }
}

function preferKeyFile(config: Config): void {
  for (const role of ROLES) {
    const model = config.models[role];
    if (model.apiKeyFile !== undefined) {
      delete model.apiKeyEnv;
    }
  }
}

async function validateKeyFiles(config: Config): Promise<void> {
  for (const role of ROLES) {
    const path = config.models[role].apiKeyFile;
    if (path === undefined) continue;
    let stats;
    try {
      stats = await stat(path);
    } catch {
      throw new ConfigError(`读不到 ${role}.apiKeyFile：${path}`, "KEY_FILE_UNREADABLE");
    }
    const mode = stats.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new ConfigError(
        `${role}.apiKeyFile 权限过宽（${mode.toString(8)}），要求 mode & 0o077 === 0（600/400）`,
        "KEY_PERMISSION_TOO_OPEN",
      );
    }
  }
}

function resolvePath(cwd: string, path: string): string {
  return isAbsolute(path) ? path : resolve(cwd, path);
}

function localConfigPath(configPath: string): string {
  return configPath.endsWith(".json")
    ? `${configPath.slice(0, -".json".length)}.local.json`
    : `${configPath}.local.json`;
}

async function readJsonIfPresent(
  path: string,
  mode: "default" | "required" | "optional",
): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error) && (mode === "optional" || mode === "default")) return undefined;
    throw new ConfigError(
      mode === "required"
        ? `找不到配置文件：${path}（用 --config 或 PCT_CONFIG 指定的路径不存在）`
        : `找不到配置文件：${path}（也可用 --config 或 PCT_CONFIG 指定）`,
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new ConfigError(`${path}: JSON 解析失败：${errorMessage(error)}`);
  }
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 深合并：对象递归，数组/标量/null 直接覆盖；undefined 表示“没提供”。 */
function deepMerge(base: unknown, override: unknown): unknown {
  if (override === undefined) return base;
  if (isPlainObject(base) && isPlainObject(override)) {
    const merged: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(override)) {
      merged[key] = deepMerge(base[key], value);
    }
    return merged;
  }
  return override;
}

/**
 * 环境变量覆盖（D2）。名字固定、可 grep：
 *
 *   PCT_CONFIG
 *   PCT_MODEL_{ROLE} / PCT_BASE_URL_{ROLE} / PCT_API_KEY_ENV_{ROLE}
 *   PCT_API_KEY_FILE_{ROLE} / PCT_TEMPERATURE_{ROLE} / PCT_THINKING_{ROLE}
 *   PCT_TOOLS_{ROLE} / PCT_REASONING_EFFORT_{ROLE}
 *   PCT_MAX_ATTEMPTS_PER_STEP / PCT_MAX_REPLANS / PCT_BUDGET_TOKENS
 *   PCT_MAX_STEPS / PCT_TIMEOUT_MS / PCT_VERIFY_COMMAND / PCT_VERIFY_TIMEOUT_MS
 *   PCT_RUNS_DIR / PCT_SELF_CHECK
 */
function envOverrides(env: NodeJS.ProcessEnv): unknown {
  const overrides: Record<string, unknown> = {};
  const models: Record<string, Record<string, unknown>> = {};

  for (const role of ROLES) {
    const upper = role.toUpperCase();
    const model = readEnv(env, `PCT_MODEL_${upper}`);
    if (model !== undefined) {
      models[role] ??= {};
      models[role].model = model.trim().toLowerCase() === "off" ? null : model;
    }

    const baseURL = readEnv(env, `PCT_BASE_URL_${upper}`);
    if (baseURL !== undefined) {
      models[role] ??= {};
      models[role].baseURL = baseURL;
    }

    const apiKeyEnv = readEnv(env, `PCT_API_KEY_ENV_${upper}`);
    if (apiKeyEnv !== undefined) {
      models[role] ??= {};
      models[role].apiKeyEnv = apiKeyEnv;
    }

    const apiKeyFile = readEnv(env, `PCT_API_KEY_FILE_${upper}`);
    if (apiKeyFile !== undefined) {
      models[role] ??= {};
      models[role].apiKeyFile = apiKeyFile;
    }

    const temperature = readNumberEnv(env, `PCT_TEMPERATURE_${upper}`, "number");
    if (temperature !== undefined) {
      models[role] ??= {};
      models[role].temperature = temperature;
    }

    const thinking = readBoolEnv(env, `PCT_THINKING_${upper}`);
    if (thinking !== undefined) {
      models[role] ??= {};
      models[role].thinking = thinking;
    }

    const tools = readBoolEnv(env, `PCT_TOOLS_${upper}`);
    if (tools !== undefined) {
      models[role] ??= {};
      models[role].tools = tools;
    }

    const effort = readEnv(env, `PCT_REASONING_EFFORT_${upper}`);
    if (effort !== undefined) {
      models[role] ??= {};
      models[role].reasoningEffort = effort;
    }
  }
  if (Object.keys(models).length > 0) overrides.models = models;

  const limits: Record<string, unknown> = {};
  assignNumber(limits, "maxAttemptsPerStep", readNumberEnv(env, "PCT_MAX_ATTEMPTS_PER_STEP", "int"));
  assignNumber(limits, "maxReplans", readNumberEnv(env, "PCT_MAX_REPLANS", "int"));
  assignNumber(limits, "budgetTokens", readNumberEnv(env, "PCT_BUDGET_TOKENS", "int"));
  assignNumber(limits, "maxSteps", readNumberEnv(env, "PCT_MAX_STEPS", "int"));
  assignNumber(limits, "timeoutMs", readNumberEnv(env, "PCT_TIMEOUT_MS", "int"));
  assignNumber(limits, "maxModelCalls", readNumberEnv(env, "PCT_MAX_MODEL_CALLS", "int"));
  assignNumber(limits, "maxCostPerRun", readNumberEnv(env, "PCT_MAX_COST_PER_RUN", "number"));
  assignNumber(limits, "maxSelfChecks", readNumberEnv(env, "PCT_MAX_SELF_CHECKS", "int"));
  const selfCheckCommand = readEnv(env, "PCT_SELF_CHECK_COMMAND");
  if (selfCheckCommand !== undefined) limits.selfCheckCommand = selfCheckCommand;
  assignNumber(limits, "selfCheckTimeoutMs", readNumberEnv(env, "PCT_SELF_CHECK_TIMEOUT_MS", "int"));
  assignNumber(
    limits,
    "maxEditCharsPerCall",
    readNumberEnv(env, "PCT_MAX_EDIT_CHARS_PER_CALL", "int"),
  );
  if (Object.keys(limits).length > 0) overrides.limits = limits;

  const verify: Record<string, unknown> = {};
  const command = readEnv(env, "PCT_VERIFY_COMMAND");
  if (command !== undefined) verify.command = command;
  assignNumber(verify, "timeoutMs", readNumberEnv(env, "PCT_VERIFY_TIMEOUT_MS", "int"));
  if (Object.keys(verify).length > 0) overrides.verify = verify;

  const runsDir = readEnv(env, "PCT_RUNS_DIR");
  if (runsDir !== undefined) overrides.runsDir = runsDir;

  const selfCheck = readBoolEnv(env, "PCT_SELF_CHECK");
  if (selfCheck !== undefined) overrides.selfCheck = selfCheck;

  return overrides;
}

function cliOverrides(models: Partial<Record<Role, string>> | undefined): unknown {
  if (models === undefined) return undefined;
  const out: Record<string, Record<string, unknown>> = {};
  for (const role of ROLES) {
    const value = models[role];
    if (value === undefined) continue;
    out[role] = { model: value.trim().toLowerCase() === "off" ? null : value };
  }
  return Object.keys(out).length > 0 ? { models: out } : undefined;
}

function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  if (value === undefined || value === "") return undefined;
  return value;
}

function readNumberEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  kind: "int" | "number",
): number | undefined {
  const raw = readEnv(env, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new ConfigError(`${name}=${JSON.stringify(raw)} 不是合法数字`);
  }
  if (kind === "int" && !Number.isInteger(value)) {
    throw new ConfigError(`${name}=${JSON.stringify(raw)} 必须是整数`);
  }
  return value;
}

function readBoolEnv(env: NodeJS.ProcessEnv, name: string): boolean | undefined {
  const raw = readEnv(env, name);
  if (raw === undefined) return undefined;
  const value = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  throw new ConfigError(`${name}=${JSON.stringify(raw)} 不是合法布尔值`);
}

function assignNumber(target: Record<string, unknown>, key: string, value: number | undefined): void {
  if (value !== undefined) target[key] = value;
}

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(根)";
    return `${path}: ${issue.message}`;
  });
}

/** `--model coder=deepseek-flash` 形式的 CLI 参数解析（§10）。 */
export function parseModelFlag(value: string): Partial<Record<Role, string>> {
  const [role, ...rest] = value.split("=");
  const model = rest.join("=").trim();
  if (!isRole(role) || model === "") {
    throw new ConfigError(`--model 格式应为 <planner|coder|tester>=<model>，收到：${value}`);
  }
  return { [role]: model };
}

function isRole(value: string | undefined): value is Role {
  return value !== undefined && (ROLES as readonly string[]).includes(value);
}

/** 便于 CLI/报告展示：join 后的配置路径（不读文件）。 */
export function configPathIn(cwd: string, configPath?: string): string {
  return configPath === undefined ? join(cwd, CONFIG_FILE) : resolvePath(cwd, configPath);
}
