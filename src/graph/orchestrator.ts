/**
 * 对外入口：委托给 LangGraph 运行时（docs/02-design.md §8）。
 *
 * 保留这个文件是为了给 CLI 与测试一个稳定入口；实现全部在 runtime.ts。
 */
import { join } from "node:path";

export { runTask, type RunResult, type RunTaskInput } from "./runtime.ts";
export { inventoryOf } from "./run-helpers.ts";

/** 供测试/CLI 直接拼日志路径，不额外建目录。 */
export function runLogPath(runsDir: string, runId: string): string {
  return join(runsDir, runId, "run.jsonl");
}
