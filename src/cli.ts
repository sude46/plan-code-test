#!/usr/bin/env node
/**
 * CLI 入口（docs/02-design.md §10）
 *
 *   run    --repo <path> --task "<描述>" [--mode branch|isolated] [--step] [--dry-run] [--config <file>] [--model role=id]
 *   replay <runId>
 *   report <runId>
 *   list
 */
import { access, readdir, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import {
  ConfigError,
  describeConfig,
  loadConfig,
  parseModelFlag,
  type Role,
} from "./config.ts";
import { buildInventory } from "./context/inventory.ts";
import { runDoctor } from "./context/doctor.ts";
import { initRepoConfig, loadRepoConfig, repoConfigLayer } from "./context/repo-config.ts";
import { detectVerifyCommand } from "./context/verify.ts";
import { CheckpointError, readCheckpoint } from "./graph/checkpoint.ts";
import { diffNameOnly, diffRange, diffStat, rootCommit } from "./graph/workspace.ts";
import { runTask, type RunResult } from "./graph/orchestrator.ts";
import { formatEvalTable, runEval } from "./graph/eval.ts";
import { formatEvent, readEvents, type Event } from "./log/events.ts";
import { redactSecrets } from "./log/redact.ts";
import { createChatRoles } from "./roles/chat.ts";
import { runSelfCheck } from "./roles/selfcheck.ts";
import { createCommandTester } from "./roles/tester.ts";
import type { WarningCode } from "./protocol/schema.ts";

interface Flags {
  positionals: string[];
  values: Map<string, string>;
  switches: Set<string>;
}

function parseArgs(argv: readonly string[]): Flags {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  const switches = new Set<string>();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      values.set(arg.slice(2, eq), arg.slice(eq + 1));
      continue;
    }
    const name = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      values.set(name, next);
      i += 1;
    } else {
      switches.add(name);
    }
  }
  return { positionals, values, switches };
}

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  const flags = parseArgs(rest);

  switch (command) {
    case "run":
      return commandRun(flags);
    case "init":
      return commandInit(flags);
    case "doctor":
      return commandDoctor(flags);
    case "resume":
      return commandResume(flags);
    case "replay":
      return commandReplay(flags);
    case "report":
      return commandReport(flags);
    case "patch":
      return commandPatch(flags);
    case "pr":
      return commandPr(flags);
    case "list":
      return commandList(flags);
    case "eval":
      return commandEval(flags);
    case undefined:
    case "--help":
    case "help":
      printHelp();
      return 0;
    default:
      console.error(`未知命令：${command}`);
      printHelp();
      return 2;
  }
}

async function commandRun(flags: Flags): Promise<number> {
  const repo = flags.values.get("repo");
  const taskFile = flags.values.get("task-file");
  let task = flags.values.get("task");
  if (task !== undefined && taskFile !== undefined) {
    console.error("--task 与 --task-file 只能给一个");
    return 2;
  }
  if (task === undefined && taskFile !== undefined) {
    try {
      task = (await readFile(taskFile, "utf8")).trim();
    } catch (error) {
      console.error(
        `读不到 task 文件：${taskFile}（${error instanceof Error ? error.message : String(error)}）`,
      );
      return 2;
    }
  }
  if (repo === undefined || task === undefined || task === "") {
    console.error('run 需要 --repo <path> 与 --task "<描述>"（或 --task-file <path>）');
    return 2;
  }

  const modelOverrides: Partial<Record<Role, string>> = {};
  for (const value of collectRepeated(flags, "model")) {
    Object.assign(modelOverrides, parseModelFlag(value));
  }

  const env: NodeJS.ProcessEnv = { ...process.env };
  const repoConfig = await loadRepoConfig(resolve(repo));
  const repoLayer = repoConfig === undefined ? undefined : repoConfigLayer(repoConfig);
  const verifyOverride = flags.values.get("verify");
  if (verifyOverride !== undefined) env.PCT_VERIFY_COMMAND = verifyOverride;
  if (env.PCT_VERIFY_COMMAND === undefined && repoConfig?.verify === undefined) {
    const detected = await detectVerifyCommand(resolve(repo));
    if (detected !== undefined) env.PCT_VERIFY_COMMAND = detected;
  }
  const keyFile = flags.values.get("api-key-file");
  if (keyFile !== undefined) {
    env.PCT_API_KEY_FILE_PLANNER = keyFile;
    env.PCT_API_KEY_FILE_CODER = keyFile;
  }
  const keyEnv = flags.values.get("api-key-env");
  if (keyEnv !== undefined) {
    env.PCT_API_KEY_ENV_PLANNER = keyEnv;
    env.PCT_API_KEY_ENV_CODER = keyEnv;
  }

  const config = await loadConfig({
    cwd: process.cwd(),
    env,
    configPath: flags.values.get("config"),
    models: modelOverrides,
    repoConfig: repoLayer,
  });

  const quiet = flags.switches.has("quiet");
  const dryRun = flags.switches.has("dry-run");
  const mode = flags.values.get("mode") === "isolated" ? "isolated" : "branch";

  if (!quiet) {
    console.error(`[config] ${describeConfig(config)}`);
  }

  if (dryRun) {
    const inventory = await buildInventory(repo);
    const roles = await createChatRoles(config, process.env);
    const plan = await roles.planner.plan({ task, repoPath: resolve(repo), inventory });
    console.log(JSON.stringify(plan, null, 2));
    return 0;
  }

  const selfCheck = await runSelfCheck(config, process.env);
  const warnings: WarningCode[] = selfCheck.warnings;
  if (!quiet) {
    for (const note of selfCheck.notes) console.error(`[selfcheck] ${note}`);
  }

  const roles = await createChatRoles(config, process.env);
  const result = await runTask({
    task,
    repoPath: repo,
    mode,
    config,
    planner: roles.planner,
    coder: roles.coder,
    debugger: roles.debugger,
    reviewer: roles.reviewer,
    tester: createCommandTester(),
    warnings,
    allowUnisolated: flags.switches.has("allow-unisolated"),
    onEvent: quiet ? undefined : printEvent,
  });

  printResult(result);
  return result.verdict === "pass" ? 0 : 1;
}

async function commandResume(flags: Flags): Promise<number> {
  const runId = flags.positionals[0];
  if (runId === undefined) {
    console.error("resume 需要 <runId>");
    return 2;
  }

  const modelOverrides: Partial<Record<Role, string>> = {};
  for (const value of collectRepeated(flags, "model")) {
    Object.assign(modelOverrides, parseModelFlag(value));
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  const keyFile = flags.values.get("api-key-file");
  if (keyFile !== undefined) {
    env.PCT_API_KEY_FILE_PLANNER = keyFile;
    env.PCT_API_KEY_FILE_CODER = keyFile;
  }
  const keyEnv = flags.values.get("api-key-env");
  if (keyEnv !== undefined) {
    env.PCT_API_KEY_ENV_PLANNER = keyEnv;
    env.PCT_API_KEY_ENV_CODER = keyEnv;
  }
  const config = await loadConfig({
    cwd: process.cwd(),
    env,
    configPath: flags.values.get("config"),
    models: modelOverrides,
  });
  const checkpoint = await readCheckpoint(join(config.runsDir, runId));
  if (checkpoint.status === "done") {
    console.error(`run ${runId} 已经完成，拒绝续跑`);
    return 2;
  }

  const quiet = flags.switches.has("quiet");
  if (!quiet) {
    console.error(`[resume] ${runId}  cursor=${checkpoint.cursor}/${checkpoint.plan.length}`);
  }

  const roles = await createChatRoles(config, env);
  const result = await runTask({
    task: checkpoint.task,
    repoPath: checkpoint.repoPath,
    mode: checkpoint.mode,
    config,
    planner: roles.planner,
    coder: roles.coder,
    debugger: roles.debugger,
    reviewer: roles.reviewer,
    tester: createCommandTester(),
    resumeRunId: runId,
    allowUnisolated: flags.switches.has("allow-unisolated"),
    onEvent: quiet ? undefined : printEvent,
  });

  printResult(result);
  return result.verdict === "pass" ? 0 : 1;
}

async function commandPatch(flags: Flags): Promise<number> {
  const runId = flags.positionals[0];
  if (runId === undefined) {
    console.error("patch 需要 <runId>");
    return 2;
  }
  const runsDir = flags.values.get("runs-dir") ?? "runs";
  const runDir = join(runsDir, runId);
  let workPath = join(runDir, "work");
  let baseline: string | undefined;
  try {
    const checkpoint = await readCheckpoint(runDir);
    workPath = checkpoint.workPath;
    baseline = checkpoint.baselineSha;
  } catch {
    // 旧 run 没有 checkpoint：用 work 副本的根提交当基线。
  }
  try {
    const from = baseline ?? (await rootCommit(workPath));
    process.stdout.write(await diffRange(workPath, from, "HEAD"));
    return 0;
  } catch (error) {
    console.error(
      `导出 patch 失败：${error instanceof Error ? error.message : String(error)}`,
    );
    return 2;
  }
}

async function commandPr(flags: Flags): Promise<number> {
  const runId = flags.positionals[0];
  if (runId === undefined) {
    console.error("pr 需要 <runId>");
    return 2;
  }
  const runsDir = flags.values.get("runs-dir") ?? "runs";
  const runDir = join(runsDir, runId);
  let events: Event[];
  try {
    events = await readEvents(join(runDir, "run.jsonl"));
  } catch (error) {
    console.error(
      `读不到 run 日志：${join(runDir, "run.jsonl")}（${error instanceof Error ? error.message : String(error)}）`,
    );
    return 2;
  }
  const started = events.find((event) => event.type === "run_started");
  const finished = events.filter((event) => event.type === "run_finished").at(-1);
  let workPath = join(runDir, "work");
  let baseline: string | undefined;
  try {
    const checkpoint = await readCheckpoint(runDir);
    workPath = checkpoint.workPath;
    baseline = checkpoint.baselineSha;
  } catch {
    // 旧 run 没有 checkpoint
  }
  let stat = "";
  let files: string[] = [];
  try {
    const from = baseline ?? (await rootCommit(workPath));
    stat = await diffStat(workPath, from);
    files = await diffNameOnly(workPath, from);
  } catch {
    // 工作副本不存在时仍输出结果段
  }

  const task = String(started?.data.task ?? "").trim();
  const firstLine = task.split("\n")[0] ?? "";
  const title =
    (firstLine.length > 72 ? `${firstLine.slice(0, 72)}…` : firstLine) || `run ${runId}`;
  const usage = finished?.data.usage as
    | { calls?: unknown; totalTokens?: unknown }
    | undefined;
  const cost = typeof finished?.data.costCNY === "number" ? finished.data.costCNY : undefined;
  const tests = [...new Set(
    events
      .filter((event) => event.type === "test_run")
      .map((event) => String(event.data.command ?? ""))
      .filter((command) => command !== ""),
  )];
  const lines = [
    `# ${title}`,
    "",
    "## 结果",
    `- verdict: **${String(finished?.data.verdict ?? "?")}**`,
    `- attempts: ${String(finished?.data.attempts ?? "?")} / replans: ${String(finished?.data.replans ?? "?")}`,
    `- cost: ${cost === undefined ? "?" : cost.toFixed(4)} 元, calls: ${String(usage?.calls ?? "?")}`,
    `- run: \`${runId}\``,
    "",
    "## 改动",
    "",
    files.length > 0 ? `变更 ${files.length} 个文件：` : "（没有已提交改动）",
    stat.trim() === "" ? "" : "```\n" + stat.trim() + "\n```",
    "",
    "## 验证",
    "",
    ...(tests.length > 0
      ? tests.map((command) => `- \`${redactSecrets(command)}\``)
      : ["（没有测试记录）"]),
    "",
    "## 备注",
    "",
    `- terminated_reason: ${String(finished?.data.reason ?? "-")}`,
    `- 导出补丁：\`pct patch ${runId}\``,
  ];
  console.log(lines.filter((line) => line !== undefined).join("\n"));
  return 0;
}

async function commandInit(flags: Flags): Promise<number> {
  const repo = flags.values.get("repo");
  if (repo === undefined) {
    console.error("init 需要 --repo <path>");
    return 2;
  }
  const root = resolve(repo);
  const verify = flags.values.get("verify") ?? (await detectVerifyCommand(root));
  if (verify === undefined) {
    console.error("无法自动检测验收命令；请用 --verify \"<命令>\" 指定");
    return 2;
  }
  try {
    const path = await initRepoConfig({
      repoPath: root,
      verify,
      selfCheck: flags.values.get("self-check"),
      force: flags.switches.has("force"),
    });
    console.log(`写入 ${path}`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

async function commandDoctor(flags: Flags): Promise<number> {
  const repoPath = flags.values.get("repo") ?? ".";
  const checks = await runDoctor({
    repoPath,
    env: process.env,
    runsDir: flags.values.get("runs-dir"),
  });
  for (const check of checks) {
    const symbol = check.level === "ok" ? "✔" : check.level === "warn" ? "⚠" : "✖";
    console.log(`${symbol} ${check.name}: ${check.detail}`);
  }
  return checks.some((check) => check.level === "error") ? 1 : 0;
}

async function commandReplay(flags: Flags): Promise<number> {
  const runId = flags.positionals[0];
  if (runId === undefined) {
    console.error("replay 需要 <runId>");
    return 2;
  }
  const path = await resolveRunFile(runId);
  if (path === undefined) return 2;
  for (const event of await readEvents(path)) {
    console.log(formatEvent(event));
  }
  return 0;
}

async function commandReport(flags: Flags): Promise<number> {
  const runId = flags.positionals[0];
  if (runId === undefined) {
    console.error("report 需要 <runId>");
    return 2;
  }
  const path = await resolveRunFile(runId);
  if (path === undefined) return 2;
  console.log(renderReport(await readEvents(path)));
  return 0;
}

async function commandEval(flags: Flags): Promise<number> {
  const config = await loadConfig({
    cwd: process.cwd(),
    configPath: flags.values.get("config"),
  });
  const roles = await createChatRoles(config, process.env);
  const outcomes = await runEval({
    cwd: process.cwd(),
    tasksPath: flags.values.get("tasks") ?? "evals/tasks.json",
    config,
    planner: roles.planner,
    coder: roles.coder,
    debugger: roles.debugger,
    reviewer: roles.reviewer,
    tester: createCommandTester(),
    allowUnisolated: flags.switches.has("allow-unisolated"),
    only: flags.values.get("task"),
    resumeRunId: flags.values.get("resume"),
    onProgress: (line) => console.error(line),
  });
  console.log(formatEvalTable(outcomes));
  return outcomes.every((outcome) => outcome.verdict === "pass") ? 0 : 1;
}

async function commandList(flags: Flags): Promise<number> {
  const runsDir = flags.values.get("runs-dir") ?? "runs";
  let entries: string[];
  try {
    entries = await readdir(runsDir);
  } catch {
    console.log("（还没有 run）");
    return 0;
  }

  const rows: string[] = [];
  for (const runId of entries.sort().reverse()) {
    try {
      await access(join(runsDir, runId, "run.jsonl"));
    } catch {
      // eval-* / 临时目录没有 run.jsonl，不是一次 run
      continue;
    }
    try {
      const events = await readEvents(join(runsDir, runId, "run.jsonl"));
      const finished = events.filter((event) => event.type === "run_finished").at(-1);
      const started = events.find((event) => event.type === "run_started");
      const verdict = String(finished?.data.verdict ?? "?");
      const attempts = String(finished?.data.attempts ?? "?");
      const cost =
        typeof finished?.data.costCNY === "number" ? finished.data.costCNY.toFixed(4) : "?";
      const reason = String(finished?.data.reason ?? "-");
      const task = String(started?.data.task ?? "").slice(0, 50);
      rows.push(
        `${runId}  ${verdict.padEnd(5)} attempts=${attempts} cost=${cost} reason=${reason}  ${task}`,
      );
    } catch {
      rows.push(`${runId}  (无法读取)`);
    }
  }
  console.log(rows.join("\n"));
  return 0;
}

async function resolveRunFile(runId: string): Promise<string | undefined> {
  const direct = isAbsolute(runId) ? runId : join("runs", runId, "run.jsonl");
  try {
    await readEvents(direct);
    return direct;
  } catch {
    console.error(`找不到可读的 run 日志：${direct}`);
    return undefined;
  }
}

function printEvent(event: Event): void {
  const data = event.data;
  switch (event.type) {
    case "run_started":
      console.error(`[run] ${event.runId}  task=${String(data.task ?? "")}`);
      break;
    case "run_resumed":
      console.error(
        `[resume] ${event.runId}  cursor=${String(data.previousCursor ?? "?")}/${String(data.planSteps ?? "?")}`,
      );
      break;
    case "plan_proposed": {
      const steps = Array.isArray(data.steps) ? data.steps.length : 0;
      console.error(`[plan] ${steps} steps`);
      break;
    }
    case "step_started":
      console.error(`[code] ${String(data.stepId ?? "")} (${String(data.kind ?? "")})`);
      break;
    case "edit_applied":
      console.error(`[edit] ${String(data.path ?? "")} ${String(data.op ?? "")}`);
      break;
    case "test_run":
      console.error(
        `[test] ${String(data.command ?? "")} → ${data.passed === true ? "PASS" : "FAIL"} (${String(data.exitCode ?? "?")})`,
      );
      break;
    case "retry":
      console.error(`[retry] ${String(data.code ?? "")} attempt ${String(data.attempt ?? "")}/${String(data.max ?? "")}`);
      break;
    case "replan":
      console.error(`[replan] ${String(data.code ?? "")}`);
      break;
    case "diagnose":
      console.error(
        `[diagnose] ${Array.isArray(data.suspectFiles) ? data.suspectFiles.join(", ") : String(data.error ?? "")}`,
      );
      break;
    case "script_run":
      console.error(
        `[script] ${String(data.stepId ?? "")} exit=${String(data.exitCode ?? "?")}${data.unisolated === true ? " ⚠ 未断网" : ""}`,
      );
      break;
    case "warning":
      console.error(`[warn] ${String(data.code ?? "")}`);
      break;
    case "run_finished":
      console.error(`[done] ${String(data.verdict ?? "")} attempts=${String(data.attempts ?? "")}`);
      break;
    default:
      break;
  }
}

function printResult(result: RunResult): void {
  console.log(
    JSON.stringify(
      {
        runId: result.runId,
        verdict: result.verdict,
        attempts: result.attempts,
        replans: result.replans,
        terminatedReason: result.terminatedReason ?? null,
        runLog: result.runPath,
        workPath: result.workPath,
      },
      null,
      2,
    ),
  );
}

function renderReport(events: readonly Event[]): string {
  const started = events.find((event) => event.type === "run_started");
  const finished = events.filter((event) => event.type === "run_finished").at(-1);
  const steps = events.filter((event) => event.type === "step_started").length;
  const tests = events.filter((event) => event.type === "test_run");
  const retries = events.filter((event) => event.type === "retry").length;
  const warnings = events.filter((event) => event.type === "warning");

  const unisolated = events.some(
    (event) => event.type === "script_run" && event.data.unisolated === true,
  );
  const lines: string[] = [
    `# Run ${String(started?.data.task ?? "")}`,
    ...(unisolated ? ["", "> ⚠️ **未断网运行**：本次包含 `--allow-unisolated` 降级的 generate 步骤。"] : []),
    "",
    `- verdict: **${String(finished?.data.verdict ?? "?")}**`,
    `- attempts: ${String(finished?.data.attempts ?? "?")} / replans: ${String(finished?.data.replans ?? "?")}`,
    `- steps: ${steps}, retries: ${retries}`,
    `- terminated_reason: ${String(finished?.data.reason ?? "-")}`,
  ];
  const usage = finished?.data.usage as
    | { calls?: unknown; totalTokens?: unknown }
    | undefined;
  const cost = typeof finished?.data.costCNY === "number" ? finished.data.costCNY : undefined;
  if (usage !== undefined || cost !== undefined) {
    lines.push(
      `- cost: ${cost === undefined ? "?" : cost.toFixed(4)} 元, ` +
        `calls: ${String(usage?.calls ?? "?")}, tokens: ${String(usage?.totalTokens ?? "?")}`,
    );
  }
  if (started !== undefined && finished !== undefined) {
    const minutes = (Date.parse(finished.ts) - Date.parse(started.ts)) / 60000;
    if (Number.isFinite(minutes) && minutes >= 0) {
      lines.push(`- duration: ${minutes.toFixed(1)} 分钟`);
    }
  }
  if (warnings.length > 0) {
    lines.push(`- warnings: ${warnings.map((event) => String(event.data.code)).join(", ")}`);
  }

  lines.push("", "## 测试", "");
  if (tests.length === 0) lines.push("（没有测试记录）");
  for (const test of tests) {
    const failures = Array.isArray(test.data.failures) ? test.data.failures.length : 0;
    lines.push(
      `- ${test.data.passed === true ? "PASS" : "FAIL"} \`${String(test.data.command ?? "")}\`` +
        ` exit=${String(test.data.exitCode ?? "?")} failures=${failures}`,
    );
  }

  lines.push("", "## 时间线", "");
  for (const event of events) {
    lines.push(`- \`#${event.seq}\` ${event.type} ${JSON.stringify(event.data).slice(0, 300)}`);
  }
  return lines.join("\n");
}

function collectRepeated(flags: Flags, name: string): string[] {
  const value = flags.values.get(name);
  return value === undefined ? [] : [value];
}

function printHelp(): void {
  console.log(
    [
      "用法：",
      '  run    --repo <path> --task "<描述>" [--task-file <path>] [--mode branch|isolated] [--dry-run] [--config <file>] [--model coder=<id>]',
      '         [--verify "<命令>"] [--api-key-file <path>] [--api-key-env <NAME>]',
      '  resume <runId>  [--config <file>] [--model coder=<id>] [--api-key-file <path>]',
      "  replay <runId>",
      "  report <runId>",
      "  patch  <runId>        # 输出基线到当前的 unified diff",
      "  pr     <runId>        # 输出 PR 文案（Markdown）",
      '  init   --repo <path> [--verify "<命令>"] [--self-check "<命令>"] [--force]',
      "  doctor [--repo <path>] [--runs-dir runs]",
      "  list   [--runs-dir runs]",
      "  eval   [--tasks evals/tasks.json] [--config <file>] [--resume <runId>]",
    ].join("\n"),
  );
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    if (error instanceof ConfigError) {
      console.error(`配置错误（${error.code}）：${error.message}`);
      for (const issue of error.issues) console.error(`  - ${issue}`);
    } else if (error instanceof CheckpointError) {
      console.error(`检查点错误（${error.code}）：${error.message}`);
    } else {
      console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    }
    process.exit(2);
  });
