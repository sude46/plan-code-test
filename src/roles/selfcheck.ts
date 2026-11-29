/**
 * 启动自检（docs/02-design.md §9.2 规则 5，决策 D9）
 *
 * best-effort：任何失败只产生 WarningCode，不阻断 run。
 */
import { ChatOpenAI } from "@langchain/openai";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";

import { resolveApiKey, type Config } from "../config.ts";
import type { WarningCode } from "../protocol/schema.ts";
import { textOf } from "./chat.ts";

export interface SelfCheckResult {
  warnings: WarningCode[];
  notes: string[];
}

export async function runSelfCheck(
  config: Config,
  env: NodeJS.ProcessEnv,
): Promise<SelfCheckResult> {
  if (!config.selfCheck) return { warnings: [], notes: [] };

  const warnings = new Set<WarningCode>();
  const notes: string[] = [];

  for (const role of ["planner", "coder"] as const) {
    const model = config.models[role];
    if (model.model === null) continue;
    const key = await resolveApiKey(config, role, env);
    const baseURL = model.baseURL ?? "https://api.deepseek.com";

    try {
      const response = await fetch(`${baseURL.replace(/\/$/, "")}/models`, {
        headers: key === undefined ? {} : { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = (await response.json()) as { data?: Array<{ id?: string }> };
      const ids = (body.data ?? [])
        .map((item) => item.id)
        .filter((id): id is string => typeof id === "string");
      if (ids.length > 0 && !ids.includes(model.model)) warnings.add("MODEL_DOWNGRADED");
      notes.push(`${role}: /models=${ids.join(",") || "(空)"}`);
    } catch (error) {
      warnings.add("SELFCHECK_UNSUPPORTED");
      notes.push(`${role}: /models 不可用（${errorMessage(error)}）`);
    }

    try {
      const chat = new ChatOpenAI({
        model: model.model,
        apiKey: key ?? "missing-key",
        maxTokens: 32,
        configuration: { baseURL },
        modelKwargs: {
          response_format: { type: "json_object" },
          ...(model.thinking === false ? { thinking: { type: "disabled" } } : {}),
        },
      });
      const response = await chat.invoke([
        new SystemMessage("只输出 JSON 对象，不要解释。"),
        new HumanMessage('输出 {"ok":true}'),
      ]);
      const actual = (response as { response_metadata?: { model_name?: string } }).response_metadata
        ?.model_name;
      if (actual !== undefined && actual !== model.model) warnings.add("MODEL_DOWNGRADED");
      notes.push(`${role}: jsonMode ok${actual ? ` model=${actual}` : ""} ${textOf(response).slice(0, 20)}`);
    } catch (error) {
      warnings.add("SELFCHECK_UNSUPPORTED");
      notes.push(`${role}: jsonMode 不可用（${errorMessage(error)}）`);
    }
  }

  return { warnings: [...warnings], notes };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
