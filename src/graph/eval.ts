/**
 * 评测集执行（docs/01-criteria.md 的 5 个任务，v1 先跑 T4/T5 玩具仓库）
 *
 * 每个任务：
 * 1. 复制 fixture 到 runs/<id>/source 并 git 初始化（不碰 fixtures/ 原文件）
 * 2. 基线必须绿，否则不出结论
 * 3. isolated 跑 agent
 * 4. 把 hidden 测试复制进工作副本，再跑验收命令作为最终判定
 */
import { execFile } from "node:child_process";
import { cp, mkdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

import type { Config } from "../config.ts";
import { runTask, type RunResult } from "./runtime.ts";
import { detectSelfCheckCommand } from "../context/verify.ts";
import { runCommandTool } from "../tools/exec.ts";
import type { Coder, Debugger, Planner, Reviewer, Tester } from "../roles/types.ts";
const exec = promisify(execFile);

const hiddenFileSchema = z.strictObject({ from: z.string().min(1), to: z.string().min(1) });
const setupCopySchema = z.strictObject({ from: z.string().min(1), to: z.string().min(1) });

const evalTaskSchema = z.strictObject({
  id: z.string().min(1),
  repo: z.string().min(1),
  task: z.string().min(1),
  verify: z.string().min(1),
  difficulty: z.enum(["simple", "medium", "hard"]).optional(),
  hidden: z.array(hiddenFileSchema).optional(),
  /** 复制任务仓库时排除的目录（相对仓库根）。 */
  exclude: z.array(z.string()).optional(),
  /** 跑之前复制进工作副本的输入（例如网页快照）。 */
  setup: z.array(setupCopySchema).optional(),
});

const evalSetSchema = z.strictObject({ tasks: z.array(evalTaskSchema).min(1) });

export type EvalTask = z.infer<typeof evalTaskSchema>;

export interface EvalOutcome {
  id: string;
  difficulty?: "simple" | "medium" | "hard";
  verdict: "pass" | "fail";
  reason: string;
  runId?: string;
  runVerdict?: string;
}

export interface RunEvalOptions {
  cwd: string;
  tasksPath: string;
  config: Config;
  planner: Planner;
  coder: Coder;
  tester: Tester;
  debugger?: Debugger;
  reviewer?: Reviewer;
  runsDir?: string;
  allowUnisolated?: boolean;
  /** 只跑指定任务（id）。 */
  only?: string;
  /** 续跑已有 run；跳过复制/基线检查，只做剩余步骤与隐藏断言。 */
  resumeRunId?: string;
  onProgress?: (line: string) => void;
}

export async function loadEvalTasks(cwd: string, tasksPath: string): Promise<EvalTask[]> {
  const path = expand(isAbsolute(tasksPath) ? tasksPath : resolve(cwd, tasksPath));
  const parsed = evalSetSchema.parse(JSON.parse(await readFile(path, "utf8")));
  return parsed.tasks.map((task) => ({
    ...task,
    repo: expand(task.repo),
    verify: expand(task.verify),
    setup: task.setup?.map((item) => ({ ...item, from: expand(item.from), to: expand(item.to) })),
    hidden: task.hidden?.map((item) => ({ ...item, from: expand(item.from), to: expand(item.to) })),
  }));
}

/** 支持 ~ 与 $HOME，仓库路径不再写死某一台机器。 */
function expand(value: string): string {
  const home = process.env.HOME ?? "";
  return value.replace(/^~(?=\/|$)/, home).replace(/\$\{?HOME\}?/g, home);
}

export async function runEval(options: RunEvalOptions): Promise<EvalOutcome[]> {
  const allTasks = await loadEvalTasks(options.cwd, options.tasksPath);
  const tasks = options.only === undefined
    ? allTasks
    : allTasks.filter((task) => task.id === options.only);
  const runsDir = options.runsDir ?? options.config.runsDir;
  const outcomes: EvalOutcome[] = [];

  for (const task of tasks) {
    if (options.resumeRunId !== undefined) {
      const resumeConfig: Config = {
        ...options.config,
        verify: { ...options.config.verify, command: task.verify },
        runsDir,
      };
      const result = await runTask({
        task: task.task,
        repoPath: task.repo,
        mode: "isolated",
        config: resumeConfig,
        planner: options.planner,
        coder: options.coder,
        tester: options.tester,
        debugger: options.debugger,
        reviewer: options.reviewer,
        resumeRunId: options.resumeRunId,
        allowUnisolated: options.allowUnisolated,
      });
      await judgeRun(options, task, result, outcomes);
      continue;
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const base = join(runsDir, `eval-${stamp}-${task.id}`);
    const source = join(base, "source");
    await mkdir(dirname(source), { recursive: true });
    const repoRoot = resolve(options.cwd, task.repo);
    const excluded = task.exclude ?? [];
    await cp(repoRoot, source, {
      recursive: true,
      filter: (src) => {
        const rel = relative(repoRoot, src);
        return !excluded.some((entry) => rel === entry || rel.startsWith(`${entry}/`));
      },
    });
    for (const item of task.setup ?? []) {
      const to = join(source, item.to);
      await mkdir(dirname(to), { recursive: true });
      await cp(resolve(options.cwd, item.from), to, { recursive: true });
    }
    await gitInit(source);

    const baseline = await runCommandTool({
      cwd: source,
      command: task.verify,
      allowedCommands: [task.verify],
      timeoutMs: options.config.verify.timeoutMs,
    });
    if (!baseline.passed) {
      outcomes.push({
        id: task.id,
        difficulty: task.difficulty,
        verdict: "fail",
        reason: "基线不绿，任务不收（01-criteria §5）",
      });
      options.onProgress?.(`[eval] ${task.id}: 基线不绿，跳过`);
      continue;
    }

    const taskConfig: Config = {
      ...options.config,
      verify: { ...options.config.verify, command: task.verify },
      limits: {
        ...options.config.limits,
        selfCheckCommand:
          options.config.limits.selfCheckCommand ?? (await detectSelfCheckCommand(source)),
      },
      runsDir,
    };

    const result = await runTask({
      task: task.task,
      repoPath: source,
      mode: "isolated",
      config: taskConfig,
      planner: options.planner,
      coder: options.coder,
      tester: options.tester,
      debugger: options.debugger,
      reviewer: options.reviewer,
      setup: (task.setup ?? []).map((item) => ({
        from: join(source, item.to),
        to: item.to,
      })),
      allowUnisolated: options.allowUnisolated,
    });

    await judgeRun(options, task, result, outcomes);
  }

  return outcomes;
}

/** 把一次 run 的结果落到成绩单；pass 时再跑隐藏断言。 */
async function judgeRun(
  options: RunEvalOptions,
  task: EvalTask,
  result: RunResult,
  outcomes: EvalOutcome[],
): Promise<void> {
  if (result.verdict !== "pass") {
    outcomes.push({
      id: task.id,
      difficulty: task.difficulty,
      verdict: "fail",
      reason: `agent run 未通过（${result.terminatedReason ?? "unknown"}）`,
      runId: result.runId,
      runVerdict: result.verdict,
    });
    options.onProgress?.(`[eval] ${task.id}: agent run fail (${result.terminatedReason ?? "?"})`);
    return;
  }

  for (const hidden of task.hidden ?? []) {
    const from = resolve(options.cwd, hidden.from);
    const to = join(result.workPath, hidden.to);
    await mkdir(dirname(to), { recursive: true });
    await cp(from, to);
  }

  const hiddenResult = await runCommandTool({
    cwd: result.workPath,
    command: task.verify,
    allowedCommands: [task.verify],
    timeoutMs: options.config.verify.timeoutMs,
  });

  outcomes.push({
    id: task.id,
    difficulty: task.difficulty,
    verdict: hiddenResult.passed ? "pass" : "fail",
    reason: hiddenResult.passed ? "验收通过" : "agent 改动未通过隐藏断言",
    runId: result.runId,
    runVerdict: result.verdict,
  });
  options.onProgress?.(
    `[eval] ${task.id}: ${hiddenResult.passed ? "pass" : "fail"} (run ${result.runId})`,
  );
}

async function gitInit(dir: string): Promise<void> {
  await exec("git", ["init", "-q", "-b", "main"], { cwd: dir });
  await exec("git", ["add", "-A"], { cwd: dir });
  await exec(
    "git",
    [
      "-c",
      "user.name=eval",
      "-c",
      "user.email=eval@localhost",
      "commit",
      "-qm",
      "baseline",
    ],
    { cwd: dir },
  );
}

export function formatEvalTable(outcomes: readonly EvalOutcome[]): string {
  const passed = outcomes.filter((outcome) => outcome.verdict === "pass").length;
  const byDifficulty = new Map<string, { pass: number; total: number }>();
  for (const outcome of outcomes) {
    const layer = outcome.difficulty ?? "unrated";
    const entry = byDifficulty.get(layer) ?? { pass: 0, total: 0 };
    entry.total += 1;
    if (outcome.verdict === "pass") entry.pass += 1;
    byDifficulty.set(layer, entry);
  }
  const lines = [
    "| 任务 | 结果 | 说明 | run |",
    "| :--- | :--- | :--- | :--- |",
    ...outcomes.map(
      (outcome) =>
        `| ${outcome.id} | ${outcome.verdict} | ${outcome.reason} | ${outcome.runId ?? "-"} |`,
    ),
    "",
    `成功率（总）：${passed}/${outcomes.length}`,
    ...[...byDifficulty.entries()].map(
      ([layer, entry]) => `成功率（${layer}）：${entry.pass}/${entry.total}`,
    ),
  ];
  return lines.join("\n");
}
