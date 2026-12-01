/**
 * `pct doctor`：跑 agent 前的预检。
 *
 * 只做只读检查 + 确保 runs 目录可写；不修改目标仓库。
 */
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { loadRepoConfig, type RepoConfig } from "./repo-config.ts";
import { detectVerifyCommand } from "./verify.ts";

const exec = promisify(execFile);

export type DoctorLevel = "ok" | "warn" | "error";

export interface DoctorCheck {
  level: DoctorLevel;
  name: string;
  detail: string;
}

export interface DoctorInput {
  repoPath: string;
  env: NodeJS.ProcessEnv;
  runsDir?: string;
}

export async function runDoctor(input: DoctorInput): Promise<DoctorCheck[]> {
  const repoPath = resolve(input.repoPath);
  const checks: DoctorCheck[] = [];

  const major = Number(process.versions.node.split(".")[0]);
  checks.push({
    level: major >= 24 ? "ok" : "error",
    name: "node",
    detail: `v${process.versions.node}（需要 >= 24）`,
  });

  let clean = false;
  try {
    const status = await git(repoPath, ["status", "--porcelain"]);
    checks.push({ level: "ok", name: "git", detail: repoPath });
    clean = status.trim() === "";
    checks.push(
      clean
        ? { level: "ok", name: "worktree", detail: "clean" }
        : {
            level: "error",
            name: "worktree",
            detail: `dirty：${status.trim().split("\n").slice(0, 3).join("; ")}（不会自动 stash）`,
          },
    );
  } catch (error) {
    checks.push({
      level: "error",
      name: "git",
      detail: `不是 git 仓库或 git 不可用：${error instanceof Error ? error.message : String(error)}`,
    });
  }

  let repoConfig: RepoConfig | undefined;
  try {
    repoConfig = await loadRepoConfig(repoPath);
    checks.push({
      level: "ok",
      name: ".pct.json",
      detail:
        repoConfig === undefined
          ? "（没有，可选）"
          : [repoConfig.verify, repoConfig.selfCheck].filter(Boolean).join(" / ") ||
            "（空配置）",
    });
  } catch (error) {
    checks.push({
      level: "error",
      name: ".pct.json",
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  const verify = repoConfig?.verify ?? (await detectVerifyCommand(repoPath).catch(() => undefined));
  checks.push(
    verify === undefined
      ? {
          level: "error",
          name: "verify",
          detail: "未找到验收命令；用 --verify 或仓库 .pct.json 指定",
        }
      : { level: "ok", name: "verify", detail: verify },
  );

  checks.push(await apiKeyCheck(input.env));

  try {
    await stat(join(process.cwd(), "node_modules"));
    checks.push({ level: "ok", name: "dependencies", detail: "node_modules 已安装" });
  } catch {
    checks.push({
      level: "warn",
      name: "dependencies",
      detail: "未找到 node_modules；先运行 npm install",
    });
  }

  const runsDir = resolve(input.runsDir ?? "runs");
  try {
    await mkdir(runsDir, { recursive: true });
    await access(runsDir, constants.W_OK);
    checks.push({ level: "ok", name: "runs", detail: runsDir });
  } catch (error) {
    checks.push({
      level: "error",
      name: "runs",
      detail: `不可写：${runsDir}（${error instanceof Error ? error.message : String(error)}）`,
    });
  }

  return checks;
}

async function apiKeyCheck(env: NodeJS.ProcessEnv): Promise<DoctorCheck> {
  if (env.DEEPSEEK_API_KEY) {
    return { level: "ok", name: "api key", detail: "DEEPSEEK_API_KEY" };
  }
  const keyEnv = env.PCT_API_KEY_ENV_PLANNER ?? env.PCT_API_KEY_ENV_CODER;
  if (keyEnv !== undefined && env[keyEnv]) {
    return { level: "ok", name: "api key", detail: `环境变量 ${keyEnv}` };
  }
  const keyFile = env.PCT_API_KEY_FILE_PLANNER ?? env.PCT_API_KEY_FILE_CODER;
  if (keyFile !== undefined) {
    try {
      await stat(keyFile);
      return { level: "ok", name: "api key", detail: `key 文件 ${keyFile}` };
    } catch {
      return { level: "warn", name: "api key", detail: `key 文件不存在：${keyFile}` };
    }
  }
  return {
    level: "warn",
    name: "api key",
    detail: "未找到 DEEPSEEK_API_KEY / PCT_API_KEY_FILE_*；单测不需要，真实 run 需要",
  };
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await exec("git", args, { cwd, maxBuffer: 10_000_000 });
  return result.stdout;
}
