/**
 * 计划落地前的文件校验（B）。
 *
 * 不新增协议：只把“文件必须来自 inventory”从提示词约束变成运行时检查，
 * 坏计划在进入 coder 之前就回 planner，避免写一半才失败。
 */
import { dirname } from "node:path";

import type { PlanStep } from "../protocol/schema.ts";
import { isTestFile, normalizeRelative } from "../tools/guard.ts";

export type PlanFileCheck = { ok: true } | { ok: false; reason: string };

export type PlanCheck = { ok: true } | {
  ok: false;
  stepId: string;
  files: readonly string[];
  reason: string;
};

/** 整个计划落地前先扫一遍：任何一步坏文件都立即回 planner，不执行前面的步骤。 */
export function validatePlanFiles(
  plan: { steps: readonly PlanStep[] },
  inventory: readonly string[],
  testFiles: readonly string[],
): PlanCheck {
  for (const step of plan.steps) {
    const check = validateStepFiles(step, inventory, testFiles);
    if (!check.ok) {
      return { ...check, stepId: step.id, files: step.files };
    }
  }
  return { ok: true };
}

export function validateStepFiles(
  step: PlanStep,
  inventory: readonly string[],
  testFiles: readonly string[],
): PlanFileCheck {
  const available = new Set(inventory);

  if (step.kind === "feature" || step.kind === "verify") {
    for (const raw of step.files) {
      const path = normalizeRelative(raw);
      if (path === undefined) return deny(`非法文件路径：${raw}`);
      if (isTestFile(path)) return deny(`${step.kind} 阶段测试文件只读：${path}`);
      if (available.has(path)) continue;
      // 新功能需要新建源码/迁移：允许落在已有包目录下的新文件。
      if (step.kind === "feature" && hasExistingAncestor(path, inventory)) continue;
      return deny(`文件不在 inventory：${path}`);
    }
    return { ok: true };
  }

  if (step.kind === "bootstrap") {
    for (const raw of step.files) {
      const path = normalizeRelative(raw);
      if (path === undefined) return deny(`非法文件路径：${raw}`);
      if (!isTestFile(path)) return deny(`bootstrap 只能新建测试文件：${path}`);
      if (available.has(path)) return deny(`bootstrap 不允许修改已有文件：${path}`);

      // 已有测试根下的新包（例如 com/creator/message）是合法的。
      if (hasExistingAncestor(path, inventory)) continue;
      // 仓库还没有任何测试文件时，允许新建第一个测试根目录（例如 test/）。
      if (testFiles.length === 0) continue;
      return deny(`bootstrap 包路径不存在：${dirname(path)}`);
    }
    return { ok: true };
  }

  return { ok: true };
}

/** 路径的某个祖先目录里已有 inventory 文件，视为“落在已有包下”。 */
function hasExistingAncestor(path: string, inventory: readonly string[]): boolean {
  let directory = dirname(path);
  while (directory !== "." && directory !== "/" && directory !== "") {
    if (inventory.some((file) => file.startsWith(`${directory}/`))) return true;
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return false;
}

function deny(reason: string): PlanFileCheck {
  return { ok: false, reason };
}
