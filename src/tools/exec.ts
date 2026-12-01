/**
 * 验收命令执行（docs/02-design.md §4：tester 只允许跑配置里的 verify 命令，超时 120s）
 *
 * 白名单是“完全匹配”：命令字符串必须与配置里的某一条逐字符相同。
 */
import { spawn } from "node:child_process";

import type { VerifyFailure, VerifyResult } from "../protocol/schema.ts";
import { ToolError } from "./fs.ts";

export { ToolError } from "./fs.ts";

export interface RunCommandInput {
  cwd: string;
  command: string;
  allowedCommands: readonly string[];
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
}

const MAX_OUTPUT = 2_000_000;

export async function runCommandTool(input: RunCommandInput): Promise<VerifyResult> {
  if (!input.allowedCommands.includes(input.command)) {
    throw new ToolError("TOOL_DENIED", `命令不在 verify 白名单里：${input.command}`, {
      command: input.command,
      allowedCommands: [...input.allowedCommands],
    });
  }

  const started = Date.now();
  const run = await spawnCollect(input.command, input.cwd, input.timeoutMs, input.env);
  const durationMs = Date.now() - started;
  const exitCode = run.exitCode ?? (run.timedOut ? 124 : 1);
  const failures = parseFailures(`${run.stdout}\n${run.stderr}`);
  if (run.timedOut) {
    failures.unshift({ test: "(timeout)", message: `命令超过 ${input.timeoutMs}ms 被终止` });
  }

  return {
    command: input.command,
    exitCode,
    passed: exitCode === 0 && !run.timedOut,
    failures,
    durationMs,
    output: clipOutput(`${run.stdout}\n${run.stderr}`),
  };
}

interface SpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

function spawnCollect(
  command: string,
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv | undefined,
): Promise<SpawnResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      // 清掉自身测试运行器的标记：否则嵌套的 `node --test` 会继承 NODE_TEST_CONTEXT，
      // 以“测试子进程”身份启动，退出码不可信。
      env: cleanEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
      // 单独进程组：超时时要杀掉 shell 拉起的整个子进程树，否则孙进程会继续跑
      detached: process.platform !== "win32",
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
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

/** 子进程环境：去掉会让验证命令“以为自己是测试子进程”的变量。 */
function cleanEnv(extra: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_V8_COVERAGE;
  return env;
}

/** 超时终止整棵进程树：shell 模式下只 kill shell 会留下孙进程。 */
function killTree(child: ReturnType<typeof spawn>): void {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/** 只解析明确的失败行；解析不出来时 failures 为空，由 classifyVerifyFailure 归为 COMPILE_ERROR。 */export function parseFailures(output: string): VerifyFailure[] {
  const failures: VerifyFailure[] = [];
  const seen = new Set<string>();
  let lastPytest: VerifyFailure | undefined;

  for (const rawLine of output.split("\n")) {
    const line = rawLine.trimEnd();
    const nodeTest = /^\s*✖\s+(.+?)(?:\s+\(\d+(?:\.\d+)?m?s\))?\s*$/u.exec(line);
    const tap = /^not ok\s+\d+\s+-\s+(.+)$/.exec(line);
    const pytest = /^FAILED\s+([^\s]+)/.exec(line);
    const maven = /^\[ERROR\]\s{2,}([^\s:]+):(\d+)\s+(.*)$/.exec(line);
    const pytestError = /^E\s{2,}(.+)$/.exec(line);
    const name = nodeTest?.[1] ?? tap?.[1];
    if (maven?.[1] !== undefined) {
      const test = `${maven[1]}:${maven[2]}`;
      if (!seen.has(test)) {
        seen.add(test);
        failures.push({ test, message: maven[3] ?? "" });
      }
      continue;
    }
    if (pytest?.[1] !== undefined) {
      const test = pytest[1];
      if (!seen.has(test)) {
        seen.add(test);
        lastPytest = { test, message: "" };
        failures.push(lastPytest);
      }
      continue;
    }
    if (pytestError?.[1] !== undefined && lastPytest !== undefined && lastPytest.message === "") {
      lastPytest.message = pytestError[1].slice(0, 200);
      continue;
    }
    if (name === undefined || seen.has(name)) continue;
    seen.add(name);
    failures.push({ test: name, message: "" });
  }

  return failures;
}

/**
 * 保留头部和尾部：pytest 的 collection/import 错误在头部，warnings 在尾部。
 * 只截尾会把真正的编译错误挤掉，coder 只能看到 warnings。
 */
function clipOutput(text: string, headChars = 1500, tailChars = 1500): string {
  if (text.length <= headChars + tailChars) return text;
  return `${text.slice(0, headChars)}\n…（中间省略）…\n${text.slice(-tailChars)}`;
}
