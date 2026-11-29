/**
 * 默认 tester：不调模型，只跑白名单里的验收命令（§4、§9.2 规则 3）。
 */
import { runCommandTool } from "../tools/exec.ts";
import type { Tester, TesterInput } from "./types.ts";

export function createCommandTester(): Tester {
  return {
    verify(input: TesterInput) {
      return runCommandTool({
        cwd: input.repoPath,
        command: input.command,
        allowedCommands: input.allowedCommands,
        timeoutMs: input.timeoutMs,
      });
    },
  };
}
