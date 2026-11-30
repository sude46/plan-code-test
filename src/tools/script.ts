/**
 * generate 步骤的脚本执行（docs/02-design.md §4.0，决策 D25/D26）
 *
 * 安全线：argv 不走 shell、解释器白名单、清密钥、HOME/TMPDIR 沙箱、
 * 断网 fail closed、diff ⊆ outputs、脚本快照。
 * 不做文件系统级隔离——这一条必须在报告里标注（残留风险）。
 */
import { execFile, spawn } from "node:child_process";
import { copyFile, mkdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

import { isTestFile, normalizeRelative } from "./guard.ts";

const exec = promisify(execFile);

const INTERPRETERS = new Set(["python", "python3", "node", "npm", "npx", "make", "pytest"]);
const SCRIPT_SUFFIX = /\.(py|js|mjs|cjs|ts|mts|cts|sh)$/;
const MAX_OUTPUT = 200_000;

export interface RunScriptInput {
  repoRoot: string;
  /** runs/<runId>：脚本快照与 HOME/TMPDIR 沙箱都放这里。 */
  runDir: string;
  command: readonly string[];
  /** 允许变化的路径（目录前缀也行）。 */
  outputs: readonly string[];
  network: boolean;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  /** 人工 CLI 显式降级：断网不可用时仍执行（报告必须标注）。 */
  allowUnisolated?: boolean;
  /** 测试注入：判断 unshare -n 是否可用。 */
  canIsolateNetwork?: () => Promise<boolean>;
}

export type ScriptResult =
  | {
      ok: true;
      exitCode: number;
      durationMs: number;
      changedPaths: string[];
      stdoutSummary: string;
      network: boolean;
      unisolated: boolean;
    }
  | {
      ok: false;
      kind: "infra" | "logic";
      reason:
        | "network_isolation_unavailable"
        | "exit_nonzero"
        | "timeout"
        | "output_denied"
        | "script_missing"
        | "invalid_command";
      detail: string;
      changedPaths?: string[];
      network: boolean;
    };

export async function runScript(input: RunScriptInput): Promise<ScriptResult> {
  const invalid = validate(input);
  if (invalid !== undefined) {
    return { ok: false, kind: "logic", reason: "invalid_command", detail: invalid, network: input.network };
  }

  let unisolated = false;
  if (!input.network) {
    const canIsolate = input.canIsolateNetwork ?? detectUnshare;
    if (!(await canIsolate())) {
      if (input.allowUnisolated !== true) {
        return {
          ok: false,
          kind: "infra",
          reason: "network_isolation_unavailable",
          detail: "network:false 要求 unshare -n，但本机不可用；人工可用 --allow-unisolated 降级",
          network: input.network,
        };
      }
      unisolated = true;
    }
  }

  const before = await gitStatus(input.repoRoot);
  if (before.length > 0) {
    return {
      ok: false,
      kind: "logic",
      reason: "output_denied",
      detail: `执行前工作区不干净：${before.join(", ")}`,
      changedPaths: before,
      network: input.network,
    };
  }

  await snapshotScripts(input);

  const sandbox = join(input.runDir, "sandbox");
  await mkdir(join(sandbox, "home"), { recursive: true });
  await mkdir(join(sandbox, "tmp"), { recursive: true });

  const resolved = await resolveInterpreter(input.command);
  const argv = input.network || unisolated ? resolved : ["unshare", "-n", "--", ...resolved];
  const started = Date.now();
  const spawned = await spawnCollect(argv, input.repoRoot, input.timeoutMs, {
    ...cleanEnv(input.env),
    HOME: join(sandbox, "home"),
    TMPDIR: join(sandbox, "tmp"),
  });
  const durationMs = Date.now() - started;

  const after = await gitStatus(input.repoRoot);
  const changedPaths = after;
  const denied = after.filter((path) => !allowed(path, input.outputs));

  if (spawned.timedOut) {
    return {
      ok: false,
      kind: "logic",
      reason: "timeout",
      detail: `脚本超过 ${input.timeoutMs}ms 被终止`,
      changedPaths,
      network: input.network,
    };
  }
  if (denied.length > 0) {
    return {
      ok: false,
      kind: "logic",
      reason: "output_denied",
      detail: `以下路径不在 outputs 白名单：${denied.join(", ")}`,
      changedPaths,
      network: input.network,
    };
  }
  if (spawned.exitCode !== 0) {
    return {
      ok: false,
      kind: "logic",
      reason: "exit_nonzero",
      detail: `退出码 ${spawned.exitCode}：${tail(spawned.stderr || spawned.stdout)}`,
      changedPaths,
      network: input.network,
    };
  }

  return {
    ok: true,
    exitCode: 0,
    durationMs,
    changedPaths,
    stdoutSummary: tail(spawned.stdout),
    network: input.network,
    unisolated,
  };
}

/** 有些机器没有 `python`，只有 `python3`；按 argv[0] 做一次别名解析。 */
async function resolveInterpreter(command: readonly string[]): Promise<string[]> {
  const first = command[0];
  if (first === undefined || basename(first) !== "python") return [...command];
  try {
    await exec("python3", ["--version"], { timeout: 5000 });
    return ["python3", ...command.slice(1)];
  } catch {
    return [...command];
  }
}

function validate(input: RunScriptInput): string | undefined {
  if (input.command.length === 0) return "command 不能为空";
  const exe = input.command[0];
  if (exe === undefined || !INTERPRETERS.has(basename(exe))) {
    return `解释器不在白名单：${exe ?? "(空)"}`;
  }
  for (const output of input.outputs) {
    if (normalizeRelative(output) === undefined) return `非法 output：${output}`;
    if (isTestFile(output)) return `outputs 不能包含测试文件：${output}`;
  }
  return undefined;
}

function allowed(path: string, outputs: readonly string[]): boolean {
  return outputs.some((output) => {
    const normalized = normalizeRelative(output);
    return normalized !== undefined && (path === normalized || path.startsWith(`${normalized}/`));
  });
}

/** 快照 argv 里指向仓库文件的脚本，便于事后审计。 */
async function snapshotScripts(input: RunScriptInput): Promise<void> {
  const scriptsDir = join(input.runDir, "scripts");
  for (const token of input.command.slice(1)) {
    const rel = normalizeRelative(token);
    if (rel === undefined || !SCRIPT_SUFFIX.test(rel)) continue;
    const source = join(input.repoRoot, rel);
    const target = join(scriptsDir, rel);
    try {
      await mkdir(dirname(target), { recursive: true });
      await copyFile(source, target);
    } catch {
      // 脚本不存在由执行阶段报错；快照失败不单独阻断
    }
  }
}

async function detectUnshare(): Promise<boolean> {
  try {
    await exec("unshare", ["-n", "true"], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

function cleanEnv(extra: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const key of Object.keys(env)) {
    if (/API_KEY|TOKEN|SECRET/i.test(key)) delete env[key];
  }
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_V8_COVERAGE;
  return env;
}

async function gitStatus(repoRoot: string): Promise<string[]> {
  const { stdout } = await exec("git", ["status", "--porcelain", "-uall"], { cwd: repoRoot, maxBuffer: 10_000_000 });
  return stdout
    .split("\n")
    .filter((line) => line.trim() !== "")
    // porcelain 的状态前缀固定两列（如 " M" / "??"）。不能先 trim，
    // 否则 " M path" 会变成 "M path"，状态字母被当成路径的一部分。
    .map((line) => line.replace(/^(.{2})\s+/, "").replace(/^"|"$/g, ""))
    .map((path) => (path.includes(" -> ") ? (path.split(" -> ").pop() ?? path) : path))
    .filter((path) => normalizeRelative(path) !== undefined || isAbsolute(path));
}

interface Spawned {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

function spawnCollect(
  argv: readonly string[],
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<Spawned> {
  return new Promise((resolvePromise) => {
    const child = spawn(argv[0] as string, argv.slice(1), {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      const pid = child.pid;
      if (pid !== undefined) {
        try {
          process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolvePromise({ stdout, stderr: `${stderr}\n${error.message}`, exitCode: 1, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ stdout, stderr, exitCode: code, timedOut });
    });
  });
}

function tail(text: string, max = 2000): string {
  return text.length <= max ? text : text.slice(-max);
}

/** 供 runtime 判断是否需要回滚。 */
export function changedBeyondOutputs(paths: readonly string[], outputs: readonly string[]): string[] {
  return paths.filter((path) => !allowed(path, outputs));
}

export function scriptsDirFor(runDir: string): string {
  return join(runDir, "scripts");
}

export function resolveScriptPath(repoRoot: string, path: string): string {
  return resolve(repoRoot, path);
}
