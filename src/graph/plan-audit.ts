/**
 * 计划审计（D63）：只记录“有没有行为检查”，不改变执行。
 *
 * 基线必须是绿的，所以现有测试只能证明回归，不能证明新增行为。
 * verificationGap 是信号，不是失败：纯重构也可能没有 bootstrap。
 */
import type { Plan } from "../protocol/schema.ts";

export interface PlanAudit {
  hasBootstrap: boolean;
  featureFiles: string[];
  bootstrapFiles: string[];
  existingTestFiles: number;
  verificationGap: boolean;
}

export function auditPlan(
  plan: Pick<Plan, "steps">,
  existingTestFiles: readonly string[],
): PlanAudit {
  const featureFiles = unique(
    plan.steps.filter((step) => step.kind === "feature").flatMap((step) => step.files),
  );
  const bootstrapSteps = plan.steps.filter((step) => step.kind === "bootstrap");
  const bootstrapFiles = unique(bootstrapSteps.flatMap((step) => step.files));
  const hasBootstrap = bootstrapSteps.length > 0;
  return {
    hasBootstrap,
    featureFiles,
    bootstrapFiles,
    existingTestFiles: existingTestFiles.length,
    verificationGap: featureFiles.length > 0 && !hasBootstrap,
  };
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}
