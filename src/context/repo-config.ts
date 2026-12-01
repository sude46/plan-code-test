/**
 * 仓库内配置 `.pct.json`（D125）
 *
 * 只允许“怎么验收 / 怎么自检 / 预算”，不允许模型、baseURL、API key：
 * 目标仓库可能不可信，不能让它改模型端点或注入凭证。
 *
 * 优先级：默认值 < 仓库配置 < 项目配置 < local config < 环境变量 < CLI。
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { ConfigError } from "../config.ts";

const limitsSchema = z
  .strictObject({
    maxAttemptsPerStep: z.number().int().positive().optional(),
    maxReplans: z.number().int().nonnegative().optional(),
    maxSteps: z.number().int().positive().optional(),
    timeoutMs: z.number().int().positive().optional(),
    maxModelCalls: z.number().int().positive().optional(),
    maxCostPerRun: z.number().positive().optional(),
    maxEditCharsPerCall: z.number().int().positive().optional(),
    maxSelfChecks: z.number().int().nonnegative().optional(),
    selfCheckTimeoutMs: z.number().int().positive().optional(),
  })
  .optional();

export const repoConfigSchema = z.strictObject({
  verify: z.string().min(1, "verify 不能为空").optional(),
  selfCheck: z.string().min(1, "selfCheck 不能为空").optional(),
  limits: limitsSchema,
});

export type RepoConfig = z.infer<typeof repoConfigSchema>;

export async function loadRepoConfig(repoPath: string): Promise<RepoConfig | undefined> {
  const path = join(repoPath, ".pct.json");
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw new ConfigError(`读不到仓库配置：${path}`, "REPO_CONFIG_UNREADABLE");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ConfigError(
      `${path}: JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
      "REPO_CONFIG_INVALID",
    );
  }
  const result = repoConfigSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues.map(
      (issue) => `${issue.path.join(".") || "(根)"}: ${issue.message}`,
    );
    throw new ConfigError(
      `${path} 不符合仓库配置格式：${issues.join("; ")}（只允许 verify/selfCheck/limits，不能放模型或密钥）`,
      "REPO_CONFIG_INVALID",
    );
  }
  return result.data;
}

export interface InitRepoConfigOptions {
  repoPath: string;
  verify: string;
  selfCheck?: string;
  force?: boolean;
}

/** 生成仓库内 `.pct.json`；已存在时默认拒绝，避免覆盖用户配置。 */
export async function initRepoConfig(options: InitRepoConfigOptions): Promise<string> {
  const path = join(options.repoPath, ".pct.json");
  let exists = true;
  try {
    await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) exists = false;
    else throw new ConfigError(`读不到仓库配置：${path}`, "REPO_CONFIG_UNREADABLE");
  }
  if (exists && options.force !== true) {
    throw new ConfigError(`仓库配置已存在：${path}（加 --force 覆盖）`, "REPO_CONFIG_EXISTS");
  }
  const config = repoConfigSchema.parse({
    verify: options.verify,
    ...(options.selfCheck === undefined ? {} : { selfCheck: options.selfCheck }),
  });
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return path;
}

/** 把仓库配置转成 loadConfig 的最低优先级覆盖层。 */export function repoConfigLayer(config: RepoConfig): Record<string, unknown> | undefined {
  const limits: Record<string, unknown> = { ...(config.limits ?? {}) };
  if (config.selfCheck !== undefined) limits.selfCheckCommand = config.selfCheck;
  const layer: Record<string, unknown> = {};
  if (config.verify !== undefined) layer.verify = { command: config.verify };
  if (Object.keys(limits).length > 0) layer.limits = limits;
  return Object.keys(layer).length > 0 ? layer : undefined;
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}
