/**
 * 事件日志（docs/02-design.md §5）
 *
 * 每次 run 一个文件：runs/<runId>/run.jsonl，append-only。
 * replay 只读 jsonl 渲染，不重跑模型。
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { z } from "zod";

export const EVENT_TYPES = [
  "run_started",
  "run_resumed",
  "plan_proposed",
  "step_started",
  "context_trimmed",
  "edit_applied",
  "test_run",
  "verdict",
  "retry",
  "replan",
  "schema_violation",
  "diagnose",
  "rebootstrap",
  "no_progress",
  "test_review",
  "warning",
  "script_run",
  "self_check",
  "self_check_continue",
  "tool_call",
  "authorize",
  "budget_soft",
  "run_finished",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export const eventSchema = z.strictObject({
  seq: z.number().int().positive(),
  ts: z.string().min(1),
  runId: z.string().min(1),
  type: z.enum(EVENT_TYPES),
  data: z.record(z.string(), z.unknown()),
});

export type Event = z.infer<typeof eventSchema>;

export class LogError extends Error {
  override readonly name = "LogError";
}

export interface OpenRunLogOptions {
  runsDir: string;
  runId?: string;
  /** 测试注入固定时间，默认 new Date()。 */
  now?: () => Date;
}

export interface RunLog {
  runId: string;
  path: string;
  append(type: EventType, data: Record<string, unknown>): Promise<Event>;
}

export async function openRunLog(options: OpenRunLogOptions): Promise<RunLog> {
  const now = options.now ?? (() => new Date());
  const runId = options.runId ?? generateRunId(now());
  const dir = join(options.runsDir, runId);
  await mkdir(dir, { recursive: true });
  const path = join(dir, "run.jsonl");

  let seq = 0;
  // 续跑同一 runId 时不能从 1 重新计数，否则 replay/断言会看到重复 seq。
  try {
    const raw = await readFile(path, "utf8");
    const last = raw.split("\n").filter((line) => line.trim() !== "").at(-1);
    if (last !== undefined) {
      const parsed = JSON.parse(last) as { seq?: unknown };
      if (typeof parsed.seq === "number" && Number.isInteger(parsed.seq) && parsed.seq > 0) {
        seq = parsed.seq;
      }
    }
  } catch (error) {
    if (!isNotFound(error)) {
      throw new LogError(`已有日志无法读取：${path}`);
    }
  }
  let queue: Promise<unknown> = Promise.resolve();

  const append = (type: EventType, data: Record<string, unknown>): Promise<Event> => {
    const write = queue.then(async () => {
      seq += 1;
      const event: Event = { seq, ts: now().toISOString(), runId, type, data };
      await appendFile(path, `${JSON.stringify(event)}\n`, "utf8");
      return event;
    });
    queue = write.catch(() => undefined);
    return write;
  };

  return { runId, path, append };
}

export async function readEvents(path: string): Promise<Event[]> {
  const raw = await readFile(path, "utf8");
  const lines = raw.split("\n");
  const events: Event[] = [];

  lines.forEach((line, index) => {
    if (line.trim() === "") return;
    const lineNumber = index + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new LogError(`第 ${lineNumber} 行不是合法 JSON：${truncate(line)}`);
    }
    const result = eventSchema.safeParse(parsed);
    if (!result.success) {
      throw new LogError(`第 ${lineNumber} 行不符合事件格式：${formatIssues(result.error)}`);
    }
    events.push(result.data);
  });

  return events;
}

/** §10.2 的 replay 行：确定性、可断言、不依赖模型。 */
export function formatEvent(event: Event): string {
  return `#${String(event.seq).padStart(3, "0")} [${event.type}] ${JSON.stringify(event.data)}`;
}

export function formatEvents(events: readonly Event[]): string[] {
  return events.map(formatEvent);
}

/** runId：本地时间 YYYYMMDD-HHMMSS + 6 位随机十六进制，可按字典序排序。 */
export function generateRunId(date: Date): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, "0");
  const stamp =
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

function truncate(text: string, max = 120): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "(根)"}: ${issue.message}`)
    .join("; ");
}
