/**
 * 一次 run 的主循环（docs/02-design.md §3.2、§3.4、§5）
 *
 * 第一版是显式循环；src/graph/runtime.ts 之后用 LangGraph 实现同一个 Orchestrator 接口。
 */
import { copyFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { Config } from "../config.ts";
import { classifyVerifyFailure, decideAfterTest } from "./decide.ts";
import {
  bumpAttempt,
  bumpReplan,
  initialRunState,
  restartWithPlan,
  startStep,
  type Failure,
  type RunState,
} from "../state/state.ts";
import type { FailureCode, PlanStep } from "../protocol/schema.ts";
import { openRunLog, type RunLog } from "../log/events.ts";
import { runCommandTool } from "../tools/exec.ts";
import { ToolError, writeFileTool } from "../tools/fs.ts";
import { buildInventory } from "../context/inventory.ts";
import {
  diffSnapshots,
  hashTestFiles,
  isTestFile,
  verifyH0,
  verifyH1,
  type HashSnapshot,
} from "../tools/guard.ts";
import type { Coder, Planner, RepoInventory, Tester } from "../roles/types.ts";
import {
  commitAll,
  createBaselineWorktree,
  diffSince,
  prepareWorkspace,
  removeBaselineWorktree,
  resetHard,
  type Workspace,
  type WorkspaceMode,
} from "./workspace.ts";

export interface RunTaskInput {
  task: string;
  repoPath: string;
  /** eval 一律 isolated（§3.4）。 */
  mode: WorkspaceMode;
  config: Config;
  runsDir?: string;
  planner: Planner;
  coder: Coder;
  tester: Tester;
  now?: () => Date;
  /** 流式输出钩子（CLI 用）；不影响事件日志。 */
  onEvent?: (event: import("../log/events.ts").Event) => void;
  /** 启动自检产生的告警（§7 WarningCode）。 */
  warnings?: readonly import("../protocol/schema.ts").WarningCode[];
}

export interface RunResult {
  runId: string;
  verdict: "pass" | "fail";
  attempts: number;
  replans: number;
  terminatedReason?: FailureCode;
  runPath: string;
  workPath: string;
  mode: WorkspaceMode;
}

export async function runTask(input: RunTaskInput): Promise<RunResult> {
  const runsDir = input.runsDir ?? input.config.runsDir;
  const log = await openRunLog({ runsDir, now: input.now });
  const workspace = await prepareWorkspace({
    repoPath: input.repoPath,
    runsDir,
    runId: log.runId,
    mode: input.mode,
  });

  const warnings = input.warnings ?? [];
  const emit = async (
    type: import("../log/events.ts").EventType,
    data: Record<string, unknown>,
  ): Promise<void> => {
    const event = await log.append(type, data);
    input.onEvent?.(event);
  };

  const inventory = await inventoryOf(workspace.workPath, input.config.verify.command);
  await emit("run_started", {
    task: input.task,
    repoPath: input.repoPath,
    workPath: workspace.workPath,
    mode: workspace.mode,
    inventory,
    warnings,
  });
  for (const code of warnings) {
    await emit("warning", { code });
  }

  const h0 = await hashTestFiles(workspace.workPath);
  let h1: HashSnapshot = h0;

  let state = initialRunState({
    runId: log.runId,
    task: input.task,
    repoPath: workspace.workPath,
  });

  const startedAt = Date.now();
  const limits = {
    maxAttemptsPerStep: input.config.limits.maxAttemptsPerStep,
    maxReplans: input.config.limits.maxReplans,
  };
  const verifyCommand = input.config.verify.command;
  let stepsRun = 0;

  const finish = async (
    verdict: "pass" | "fail",
    reason?: FailureCode,
    stateAtEnd: RunState = state,
  ): Promise<RunResult> => {
    state = { ...stateAtEnd, status: verdict === "pass" ? "done" : "failed", terminatedReason: reason };
    await emit("run_finished", {
      verdict,
      attempts: state.attempts,
      replans: state.replans,
      reason: reason ?? null,
      warnings,
    });
    return {
      runId: log.runId,
      verdict,
      attempts: state.attempts,
      replans: state.replans,
      terminatedReason: reason,
      runPath: log.path,
      workPath: workspace.workPath,
      mode: workspace.mode,
    };
  };

  const fail = (code: FailureCode) => finish("fail", code);

  const replan = async (code: FailureCode): Promise<boolean> => {
    if (state.replans >= limits.maxReplans) return false;
    state = bumpReplan(state);
    await resetHard(workspace.workPath, workspace.baselineSha);
    const plan = await input.planner.plan({
      task: input.task,
      repoPath: workspace.workPath,
      inventory,
    });
    await emit("replan", { code, replans: state.replans, steps: plan.steps.length });
    if (plan.steps.length > input.config.limits.maxSteps) {
      await fail("BUDGET_EXHAUSTED");
      return true;
    }
    state = restartWithPlan(state, plan.steps);
    return true;
  };

  // 第一次计划
  {
    const plan = await input.planner.plan({
      task: input.task,
      repoPath: workspace.workPath,
      inventory,
    });
    await emit("plan_proposed", {
      steps: plan.steps.map((step) => ({ id: step.id, kind: step.kind, files: step.files })),
      constraints: plan.constraints,
    });
    if (plan.steps.length === 0 || plan.steps.length > input.config.limits.maxSteps) {
      return fail("BUDGET_EXHAUSTED");
    }
    state = restartWithPlan(state, plan.steps);
  }

  for (;;) {
    if (state.cursor >= state.plan.length) {
      return finish("pass", undefined, state);
    }

    stepsRun += 1;
    if (stepsRun > input.config.limits.maxSteps) return fail("BUDGET_EXHAUSTED");
    if (Date.now() - startedAt > input.config.limits.timeoutMs) return fail("BUDGET_EXHAUSTED");

    const step = state.plan[state.cursor];
    if (step === undefined) return fail("BUDGET_EXHAUSTED");

    await emit("step_started", {
      stepId: step.id,
      kind: step.kind,
      cursor: state.cursor,
      files: step.files,
    });

    const attemptBase = await commitAll(workspace.workPath, `baseline: ${step.id}`);
    state = bumpAttempt(startStep(state, state.cursor));

    // ---- code ----
    let codeFailure: FailureCode | undefined;
    if (step.kind !== "verify") {
      try {
        const result = await input.coder.code({
          task: input.task,
          repoPath: workspace.workPath,
          step,
          constraints: [],
          attempt: state.attempts,
          previousFailure: state.lastFailure
            ? {
                code: state.lastFailure.code,
                detail: state.lastFailure.detail,
                diff: await diffSince(workspace.workPath, attemptBase),
              }
            : undefined,
        });

        if (result.needMoreInfo !== undefined) {
          codeFailure = "INFO_INSUFFICIENT";
        } else {
          for (const edit of result.edits) {
            await writeFileTool({
              repoRoot: workspace.workPath,
              authorizedFiles: step.files,
              stage: step.kind,
              edit,
            });
            await emit("edit_applied", {
              stepId: step.id,
              path: edit.path,
              op: edit.op,
              reason: edit.reason,
            });
          }
          await commitAll(
            workspace.workPath,
            `attempt: ${step.id} try-${state.attempts}`,
          );
        }
      } catch (error) {
        codeFailure =
          error instanceof ToolError ? error.code : "SCHEMA_VIOLATION";
        if (error instanceof ToolError) {
          await emit("schema_violation", {
            stepId: step.id,
            code: error.code,
            message: error.message,
            details: error.details ?? {},
          });
        }
      }
    }

    if (codeFailure !== undefined) {
      await resetHard(workspace.workPath, attemptBase);
      state = { ...state, lastFailure: { code: codeFailure } };

      if (codeFailure === "INFO_INSUFFICIENT") {
        if (await replan(codeFailure)) continue;
        return fail(codeFailure);
      }

      if (state.attempts < limits.maxAttemptsPerStep) {
        await emit("retry", {
          stepId: step.id,
          code: codeFailure,
          attempt: state.attempts,
          max: limits.maxAttemptsPerStep,
        });
        continue;
      }
      if (state.replans < limits.maxReplans) {
        if (await replan(codeFailure)) continue;
      }
      return fail(codeFailure);
    }

    // ---- test ----
    const verifyResult = await input.tester.verify({
      repoPath: workspace.workPath,
      command: verifyCommand,
      allowedCommands: [verifyCommand],
      timeoutMs: input.config.verify.timeoutMs,
    });
    await emit("test_run", {
      stepId: step.id,
      command: verifyResult.command,
      exitCode: verifyResult.exitCode,
      passed: verifyResult.passed,
      failures: verifyResult.failures,
      durationMs: verifyResult.durationMs,
    });

    const snapshot = await hashTestFiles(workspace.workPath);

    // ---- bootstrap：红-绿检验（§4.2；01-criteria「自造测试的有效性」） ----
    if (step.kind === "bootstrap") {
      const h0Check = verifyH0(h0, snapshot);
      if (!h0Check.ok) {
        await emit("verdict", { stepId: step.id, verdict: "fail", code: "TEST_TAMPERED" });
        return fail("TEST_TAMPERED");
      }

      const addedTests = diffSnapshots(h0, snapshot).added.filter((path) => isTestFile(path));
      let bootstrapFailure: Failure | undefined;

      if (addedTests.length === 0) {
        // 只补 CI / 构建配置时没有可验证的测试：按普通步骤要求通过
        if (!verifyResult.passed) {
          bootstrapFailure = { code: classifyVerifyFailure(verifyResult), detail: verifyResult };
        }
      } else if (verifyResult.passed) {
        // 代码还没改，新测试就通过 → 测试没测到缺口
        bootstrapFailure = { code: "INVALID_TEST", detail: verifyResult };
      } else {
        const red = await runRedCheck({
          stepId: step.id,
          workPath: workspace.workPath,
          runDir: dirname(log.path),
          baselineSha: workspace.baselineSha,
          addedTests,
          tester: input.tester,
          command: verifyCommand,
          timeoutMs: input.config.verify.timeoutMs,
          emit,
        });
        if (red.passed) bootstrapFailure = { code: "INVALID_TEST", detail: red };
      }

      if (bootstrapFailure !== undefined) {
        await emit("verdict", { stepId: step.id, verdict: "fail", code: bootstrapFailure.code });
        await resetHard(workspace.workPath, attemptBase);
        state = { ...state, lastFailure: bootstrapFailure };
        if (state.attempts < limits.maxAttemptsPerStep) {
          await emit("retry", {
            stepId: step.id,
            code: bootstrapFailure.code,
            attempt: state.attempts,
            max: limits.maxAttemptsPerStep,
          });
          continue;
        }
        if (state.replans < limits.maxReplans && (await replan(bootstrapFailure.code))) continue;
        return fail(bootstrapFailure.code);
      }

      if (state.cursor + 1 >= state.plan.length) {
        // bootstrap 之后没有 feature/verify：测试是红的，不能判 pass
        return fail("INVALID_TEST");
      }

      h1 = snapshot;
      await emit("verdict", {
        stepId: step.id,
        verdict: "pass",
        code: null,
        redGreen: addedTests.length,
      });
      state = {
        ...state,
        cursor: state.cursor + 1,
        attempts: 0,
        lastFailure: undefined,
        status: "coding",
      };
      continue;
    }

    // ---- feature / verify：H1 全量校验 ----
    const h1Check = verifyH1(h1, snapshot);
    if (!h1Check.ok) {
      await emit("verdict", { stepId: step.id, verdict: "fail", code: "TEST_TAMPERED" });
      return fail("TEST_TAMPERED");
    }

    const failure: Failure | undefined = verifyResult.passed
      ? undefined
      : { code: classifyVerifyFailure(verifyResult), detail: verifyResult };
    await emit("verdict", {
      stepId: step.id,
      verdict: verifyResult.passed ? "pass" : "fail",
      code: failure?.code ?? null,
    });

    const decision = decideAfterTest({ ...state, lastFailure: failure }, limits);

    if (decision.next === "done") {
      await commitAll(workspace.workPath, `done: ${step.id}`);
      return finish("pass", undefined, state);
    }
    if (decision.next === "failed") {
      await resetHard(workspace.workPath, attemptBase);
      return fail(decision.code);
    }
    if (decision.next === "plan") {
      if (await replan(failure?.code ?? "TEST_FAILED")) continue;
      return fail(failure?.code ?? "TEST_FAILED");
    }

    if (failure !== undefined) {
      await resetHard(workspace.workPath, attemptBase);
      state = { ...state, lastFailure: failure };
      await emit("retry", {
        stepId: step.id,
        code: failure.code,
        attempt: state.attempts,
        max: limits.maxAttemptsPerStep,
      });
      continue;
    }

    state = {
      ...state,
      cursor: decision.cursor ?? state.cursor + 1,
      attempts: 0,
      lastFailure: undefined,
      status: "coding",
    };
  }
}

interface RedCheckArgs {
  stepId: string;
  workPath: string;
  runDir: string;
  baselineSha: string;
  addedTests: readonly string[];
  tester: Tester;
  command: string;
  timeoutMs: number;
  emit: (type: import("../log/events.ts").EventType, data: Record<string, unknown>) => Promise<void>;
}

/** 在基线 worktree 上只放入 bootstrap 新建的测试，必须失败（红）。 */
async function runRedCheck(args: RedCheckArgs): Promise<import("../protocol/schema.ts").VerifyResult> {
  const dir = join(args.runDir, "baseline");
  await createBaselineWorktree(args.workPath, args.baselineSha, dir);
  try {
    for (const path of args.addedTests) {
      const target = join(dir, path);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(join(args.workPath, path), target);
    }
    const result = await args.tester.verify({
      repoPath: dir,
      command: args.command,
      allowedCommands: [args.command],
      timeoutMs: args.timeoutMs,
    });
    await args.emit("test_run", {
      stepId: args.stepId,
      phase: "baseline-red",
      command: result.command,
      exitCode: result.exitCode,
      passed: result.passed,
      failures: result.failures,
      durationMs: result.durationMs,
    });
    return result;
  } finally {
    await removeBaselineWorktree(args.workPath, dir);
  }
}

export async function inventoryOf(repoPath: string, verifyCommand: string): Promise<RepoInventory> {
  const inventory = await buildInventory(repoPath);
  const candidates = inventory.verifyCandidates.includes(verifyCommand)
    ? inventory.verifyCandidates
    : [verifyCommand, ...inventory.verifyCandidates];
  return { ...inventory, verifyCandidates: candidates };
}

/** 供测试/CLI 直接读取日志路径，不额外建目录。 */
export function runLogPath(runsDir: string, runId: string): string {
  return join(runsDir, runId, "run.jsonl");
}

export type { RunLog };
