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
  const routerCheck = validateRouterRegistration(plan, inventory);
  if (!routerCheck.ok) return routerCheck;

  const migrationCheck = validateModelMigration(plan, inventory);
  if (!migrationCheck.ok) return migrationCheck;

  const contractCheck = validateContracts(plan);
  if (!contractCheck.ok) return contractCheck;

  for (const step of plan.steps) {
    const check = validateStepFiles(step, inventory, testFiles);
    if (!check.ok) {
      return { ...check, stepId: step.id, files: step.files };
    }
  }
  return { ok: true };
}

const API_V1_ROUTER = /(?:^|\/)api\/v1\/[^/]+\.py$/u;
const API_V1_INIT = /(?:^|\/)api\/v1\/__init__\.py$/u;
const MAIN_FILE = /(?:^|\/)main\.py$/u;
const ALEMBIC_PROJECT = /(?:^|\/)alembic\.ini$|(?:^|\/)alembic\/versions\//u;
const ALEMBIC_MIGRATION = /(?:^|\/)alembic\/versions\/[^/]+\.py$/u;
const NEW_SQL_MODEL = /(?:^|\/)models\/[^/]+\.py$/u;
/** 纯 KEY=VALUE（没有空格），是“命令被拆成 token”的特征。 */
const PURE_ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=\S*$/u;

/**
 * FastAPI 常见缺口：新建了 api/v1/xxx.py router，却没有把 main.py 放进计划。
 * 只对明确的新 router 文件生效；已有文件不限制。
 */
function validateRouterRegistration(
  plan: { steps: readonly PlanStep[] },
  inventory: readonly string[],
): PlanCheck {
  const newRouters = plan.steps
    .flatMap((step) => step.files)
    .filter(
      (path) =>
        API_V1_ROUTER.test(path) && !API_V1_INIT.test(path) && !inventory.includes(path),
    );
  if (newRouters.length === 0) return { ok: true };
  const hasRegistration = plan.steps.some((step) =>
    step.files.some((path) => MAIN_FILE.test(path)),
  );
  if (hasRegistration) return { ok: true };
  const owner = plan.steps.find((step) =>
    step.files.some((path) => newRouters.includes(path)),
  );
  return {
    ok: false,
    stepId: owner?.id ?? "plan",
    files: newRouters,
    reason: `新增 API router 必须在计划中包含 main.py 注册步骤：${newRouters.join(", ")}`,
  };
}

/**
 * Alembic 项目里新建 SQLAlchemy model 却没排迁移：模型与库表会长期不一致。
 * 只对 `models/*.py` 的新文件生效；没有 alembic 的仓库不判断。
 */
function validateModelMigration(
  plan: { steps: readonly PlanStep[] },
  inventory: readonly string[],
): PlanCheck {
  if (!inventory.some((path) => ALEMBIC_PROJECT.test(path))) return { ok: true };
  const newModels = plan.steps
    .flatMap((step) => step.files)
    .filter(
      (path) =>
        NEW_SQL_MODEL.test(path) &&
        !path.endsWith("/__init__.py") &&
        !inventory.includes(path),
    );
  if (newModels.length === 0) return { ok: true };
  const hasMigration = plan.steps.some((step) =>
    step.files.some((path) => ALEMBIC_MIGRATION.test(path)),
  );
  if (hasMigration) return { ok: true };
  const owner = plan.steps.find((step) =>
    step.files.some((path) => newModels.includes(path)),
  );
  return {
    ok: false,
    stepId: owner?.id ?? "plan",
    files: newModels,
    reason: `新增 model 必须在计划中包含 alembic 迁移：${newModels.join(", ")}`,
  };
}

/**
 * 跨文件契约账本：同名契约只能有一个定义；consumer 不能早于 provider。
 * 没被任何 step 提供的 consume 允许（可能是标准库/外部 API）。
 */
function validateContracts(plan: { steps: readonly PlanStep[] }): PlanCheck {
  const providers = new Map<string, { index: number; definition: string; stepId: string }>();
  const consumers: Array<{ name: string; index: number; stepId: string; files: readonly string[] }> = [];

  plan.steps.forEach((step, index) => {
    for (const contract of step.provides ?? []) {
      if (!providers.has(contract.name)) {
        providers.set(contract.name, { index, definition: contract.definition, stepId: step.id });
      }
    }
    for (const name of step.consumes ?? []) {
      consumers.push({ name, index, stepId: step.id, files: step.files });
    }
  });

  // 冲突：同名契约在不同 step 给了不同定义。
  const seen = new Map<string, { definition: string; stepId: string }>();
  for (const step of plan.steps) {
    for (const contract of step.provides ?? []) {
      const prior = seen.get(contract.name);
      if (prior === undefined) {
        seen.set(contract.name, { definition: contract.definition, stepId: step.id });
        continue;
      }
      if (prior.definition.trim() !== contract.definition.trim()) {
        return {
          ok: false,
          stepId: step.id,
          files: step.files,
          reason: `契约 ${contract.name} 定义冲突：${prior.stepId}=${prior.definition}；${step.id}=${contract.definition}`,
        };
      }
    }
  }

  for (const consumer of consumers) {
    const provider = providers.get(consumer.name);
    if (provider !== undefined && provider.index > consumer.index) {
      return {
        ok: false,
        stepId: consumer.stepId,
        files: consumer.files,
        reason: `契约 ${consumer.name} 在 ${consumer.stepId} 被消费，但由更晚的 ${provider.stepId} 提供`,
      };
    }
  }

  return { ok: true };
}

export function validateStepFiles(
  step: PlanStep,
  inventory: readonly string[],
  testFiles: readonly string[],
): PlanFileCheck {
  const verifyCheck = validateStepVerify(step);
  if (!verifyCheck.ok) return verifyCheck;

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

      // 仓库根目录永远是合法包（Go/扁平布局常在根目录放 *_test.go）。
      if (dirname(path) === ".") continue;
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

/**
 * verify 的每一项必须是一条完整命令。planner 偶尔会把一条命令拆成 token 数组
 * （["env", "JWT_SECRET=...", "-m", "pytest", ...]），runtime 只取第一项自检，
 * 等于用一个恒真命令冒充验收。这类计划在执行前直接拒绝。
 */
function validateStepVerify(step: PlanStep): PlanFileCheck {
  for (const entry of step.verify ?? []) {
    if (entry === "env" || PURE_ENV_ASSIGNMENT.test(entry) || entry.startsWith("-")) {
      return deny(`verify 必须是完整命令，检测到被拆成 token：${entry}`);
    }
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
