/**
 * 假模型：用固定脚本驱动角色，测试不需要 API key，也不产生网络调用。
 */
import {
  codeResultSchema,
  debugResultSchema,
  planSchema,
  testReviewSchema,
  type CodeResult,
  type DebugResult,
  type TestReviewResult,
} from "../protocol/schema.ts";
import type {
  Coder,
  CoderInput,
  DebugInput,
  Debugger,
  Planner,
  PlannerInput,
  Reviewer,
  TestReviewInput,
} from "./types.ts";

type Scripted<TIn, TOut> = readonly TOut[] | ((input: TIn) => TOut | Promise<TOut>);

export class ScriptedPlanner implements Planner {
  private readonly source: Scripted<PlannerInput, unknown>;
  private index = 0;

  constructor(source: Scripted<PlannerInput, unknown>) {
    this.source = source;
  }

  async plan(input: PlannerInput) {
    if (typeof this.source === "function") {
      return planSchema.parse(await this.source(input));
    }
    const next = this.source[this.index];
    if (next === undefined) {
      throw new Error("ScriptedPlanner 已无输出（脚本用尽）");
    }
    this.index += 1;
    return planSchema.parse(next);
  }
}

export class ScriptedCoder implements Coder {
  private readonly outputs: Record<string, readonly unknown[]>;
  private readonly cursor = new Map<string, number>();

  constructor(outputs: Record<string, readonly unknown[]>) {
    this.outputs = outputs;
  }

  async code(input: CoderInput): Promise<CodeResult> {
    const queue = this.outputs[input.step.id] ?? [];
    const index = this.cursor.get(input.step.id) ?? 0;
    const next = queue[index];
    if (next === undefined) {
      throw new Error(`ScriptedCoder 已无输出（step=${input.step.id}，第 ${index + 1} 次）`);
    }
    this.cursor.set(input.step.id, index + 1);
    return codeResultSchema.parse(next);
  }
}

export class ScriptedDebugger implements Debugger {
  private readonly outputs: readonly DebugResult[];
  private index = 0;

  constructor(outputs: readonly DebugResult[]) {
    this.outputs = outputs;
  }

  async diagnose(_input: DebugInput): Promise<DebugResult> {
    const next = this.outputs[this.index];
    if (next === undefined) {
      throw new Error("ScriptedDebugger 已无输出（脚本用尽）");
    }
    this.index += 1;
    return debugResultSchema.parse(next);
  }
}

export class ScriptedReviewer implements Reviewer {
  private readonly outputs: readonly TestReviewResult[];
  private index = 0;

  constructor(outputs: readonly TestReviewResult[]) {
    this.outputs = outputs;
  }

  async review(_input: TestReviewInput): Promise<TestReviewResult> {
    const next = this.outputs[this.index];
    if (next === undefined) {
      throw new Error("ScriptedReviewer 已无输出（脚本用尽）");
    }
    this.index += 1;
    return testReviewSchema.parse(next);
  }
}
