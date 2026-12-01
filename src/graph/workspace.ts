/**
 * 任务工作副本（docs/02-design.md §3.4）
 *
 * - isolated：git clone --local 到 runs/<runId>/work，完全不碰原仓库
 * - branch：在目标仓库开 pct/<runId> 分支（仅限自己的项目）
 * - 开跑前置检查：必须是 git 仓库、工作区必须干净（不自动 stash）
 */
import { execFile } from "node:child_process";
import { mkdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export type WorkspaceMode = "branch" | "isolated";

export type WorkspaceErrorCode =
  | "NOT_A_GIT_REPO"
  | "DIRTY_WORKTREE"
  | "NO_COMMITS"
  | "GIT_FAILED";

export class WorkspaceError extends Error {
  override readonly name = "WorkspaceError";
  readonly code: WorkspaceErrorCode;

  constructor(code: WorkspaceErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface PrepareWorkspaceOptions {
  repoPath: string;
  runsDir: string;
  runId: string;
  mode: WorkspaceMode;
}

export interface Workspace {
  workPath: string;
  mode: WorkspaceMode;
  /** 开跑时的 HEAD，用于失败回滚与 diff。 */
  baselineSha: string;
  /** branch 模式下的分支名。 */
  branch?: string;
}

export async function prepareWorkspace(options: PrepareWorkspaceOptions): Promise<Workspace> {
  const repoPath = resolve(options.repoPath);

  await assertGitRepo(repoPath);
  await assertClean(repoPath);
  const baselineSha = await revParse(repoPath, "HEAD").catch(() => {
    throw new WorkspaceError("NO_COMMITS", `仓库没有提交，无法建立基线：${repoPath}`);
  });

  if (options.mode === "isolated") {
    const runDir = join(resolve(options.runsDir), options.runId);
    await mkdir(runDir, { recursive: true });
    const workPath = join(runDir, "work");
    await git(undefined, ["clone", "--quiet", "--local", repoPath, workPath]);
    return { workPath, mode: "isolated", baselineSha };
  }

  const branch = `pct/${options.runId}`;
  const branches = await git(repoPath, ["branch", "--list", branch]);
  if (branches.stdout.trim() === "") {
    await git(repoPath, ["checkout", "--quiet", "-b", branch]);
  } else {
    await git(repoPath, ["checkout", "--quiet", branch]);
  }
  return { workPath: repoPath, mode: "branch", baselineSha, branch };
}

/** 续跑：复用已有工作副本，不重新 clone，也不要求原始仓库干净。 */
export async function resumeWorkspace(options: {
  workPath: string;
  mode: WorkspaceMode;
  branch?: string;
  baselineSha: string;
}): Promise<Workspace> {
  let stats;
  try {
    stats = await stat(options.workPath);
  } catch {
    throw new WorkspaceError("GIT_FAILED", `续跑找不到工作副本：${options.workPath}`);
  }
  if (!stats.isDirectory()) {
    throw new WorkspaceError("GIT_FAILED", `续跑工作副本不是目录：${options.workPath}`);
  }
  await assertGitRepo(options.workPath);
  if (options.mode === "branch" && options.branch !== undefined) {
    await git(options.workPath, ["checkout", "--quiet", options.branch]);
  }
  return {
    workPath: options.workPath,
    mode: options.mode,
    baselineSha: options.baselineSha,
    ...(options.branch === undefined ? {} : { branch: options.branch }),
  };
}

/** 提交当前全部改动；没有改动时返回当前 HEAD（不产生空提交）。 */
export async function commitAll(workPath: string, message: string): Promise<string> {
  await git(workPath, ["add", "-A"]);
  const status = await git(workPath, ["status", "--porcelain"]);
  if (status.stdout.trim() === "") {
    return revParse(workPath, "HEAD");
  }
  const identity = await identityArgs(workPath);
  await git(workPath, [...identity, "commit", "--quiet", "-m", message]);
  return revParse(workPath, "HEAD");
}

/** 失败回滚：连同未跟踪的新文件一起清掉，避免半成品进入下一步。 */
export async function resetHard(workPath: string, sha: string): Promise<void> {
  await git(workPath, ["reset", "--hard", "--quiet", sha]);
  await git(workPath, ["clean", "-fd", "--quiet"]);
}

/** 尝试基线到当前工作区的 unified diff（含未提交改动）。 */
export async function diffSince(workPath: string, sha: string): Promise<string> {
  const result = await git(workPath, ["diff", "--no-color", sha]);
  return result.stdout;
}

/** 从基线到当前的 unified diff（用于 patch 导出）。 */
export async function diffRange(workPath: string, from: string, to = "HEAD"): Promise<string> {
  const result = await git(workPath, ["diff", "--no-color", `${from}..${to}`]);
  return result.stdout;
}

/** 变更文件名列表，用于 PR 文案。 */
export async function diffNameOnly(workPath: string, from: string, to = "HEAD"): Promise<string[]> {
  const result = await git(workPath, ["diff", "--name-only", `${from}..${to}`]);
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/** 变更统计（git diff --stat），用于 PR 文案。 */
export async function diffStat(workPath: string, from: string, to = "HEAD"): Promise<string> {
  const result = await git(workPath, ["diff", "--stat", `${from}..${to}`]);
  return result.stdout;
}

/** 工作副本的根提交；没有 checkpoint 的旧 run 用它当基线。 */
export async function rootCommit(workPath: string): Promise<string> {
  const result = await git(workPath, ["rev-list", "--max-parents=0", "HEAD"]);
  return result.stdout.trim();
}

export async function revParse(workPath: string, ref: string): Promise<string> {
  const result = await git(workPath, ["rev-parse", ref]);
  return result.stdout.trim();
}

async function assertGitRepo(repoPath: string): Promise<void> {
  try {
    const result = await git(repoPath, ["rev-parse", "--is-inside-work-tree"]);
    if (result.stdout.trim() !== "true") throw new Error("not a work tree");
  } catch {
    throw new WorkspaceError("NOT_A_GIT_REPO", `不是 git 仓库：${repoPath}`);
  }
}

async function assertClean(repoPath: string): Promise<void> {
  const status = await git(repoPath, ["status", "--porcelain"]);
  if (status.stdout.trim() !== "") {
    throw new WorkspaceError(
      "DIRTY_WORKTREE",
      `工作区不干净，拒绝开跑（不自动 stash）：${repoPath}\n${status.stdout.trim()}`,
    );
  }
}

/** 仓库没配 user.email 时补一个临时身份，避免 CI 上 commit 失败。 */
async function identityArgs(workPath: string): Promise<string[]> {
  const email = await git(workPath, ["config", "user.email"]).catch(() => ({ stdout: "" }));
  if (email.stdout.trim() !== "") return [];
  return ["-c", "user.name=plan-code-test", "-c", "user.email=pct@localhost"];
}

async function git(
  cwd: string | undefined,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  try {
    const result = await exec("git", args, {
      cwd,
      maxBuffer: 10_000_000,
      windowsHide: true,
    });
    return { stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const err = error as { stderr?: string; message?: string };
    throw new WorkspaceError("GIT_FAILED", `git ${args.join(" ")} 失败：${err.stderr ?? err.message ?? ""}`);
  }
}

/** 基线 worktree：用于 bootstrap 的红-绿检验，不动当前工作副本。 */
export async function createBaselineWorktree(
  workPath: string,
  sha: string,
  dir: string,
): Promise<void> {
  await git(workPath, ["worktree", "add", "--detach", "--quiet", dir, sha]);
}

export async function removeBaselineWorktree(workPath: string, dir: string): Promise<void> {
  try {
    await git(workPath, ["worktree", "remove", "--force", dir]);
  } catch {
    // 清理失败不影响判定；runs/ 本来就不入库
  }
}
