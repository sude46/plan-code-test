/**
 * run 的公共步骤：inventory 与 bootstrap 红-绿检验。
 * 图节点（runtime.ts）与 native 实现共用，避免两套判定。
 */
import { copyFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import { buildInventory } from "../context/inventory.ts";
import type { RepoInventory, Tester } from "../roles/types.ts";
import type { VerifyResult } from "../protocol/schema.ts";
import type { EventType } from "../log/events.ts";
import {
  createBaselineWorktree,
  removeBaselineWorktree,
} from "./workspace.ts";

export async function inventoryOf(
  repoPath: string,
  verifyCommand: string,
): Promise<RepoInventory> {
  const inventory = await buildInventory(repoPath);
  const candidates = inventory.verifyCandidates.includes(verifyCommand)
    ? inventory.verifyCandidates
    : [verifyCommand, ...inventory.verifyCandidates];
  return { ...inventory, verifyCandidates: candidates };
}

export interface RedCheckArgs {
  stepId: string;
  workPath: string;
  runDir: string;
  baselineSha: string;
  addedTests: readonly string[];
  tester: Tester;
  command: string;
  timeoutMs: number;
  emit: (type: EventType, data: Record<string, unknown>) => Promise<void>;
}

/** 在基线 worktree 上只放入 bootstrap 新建的测试，必须失败（红）。 */
export async function runRedCheck(args: RedCheckArgs): Promise<VerifyResult> {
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
