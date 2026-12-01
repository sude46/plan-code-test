import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  EVENT_TYPES,
  LogError,
  formatEvent,
  openRunLog,
  readEvents,
} from "../src/log/events.ts";

async function withTmp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pct-log-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("事件类型与设计 §5 一致", () => {
  assert.deepEqual(EVENT_TYPES, [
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
  ]);
});

test("openRunLog：首次写入自动建目录，seq 从 1 递增，runId 一致", async () => {
  await withTmp(async (dir) => {
    const log = await openRunLog({
      runsDir: join(dir, "runs"),
      runId: "run-test-1",
      now: () => new Date("2026-11-29T09:40:00.000Z"),
    });
    await log.append("run_started", { task: "修复", repoPath: "fixtures/x" });
    await log.append("plan_proposed", { steps: 2 });
    await log.append("run_finished", { verdict: "pass" });

    const raw = await readFile(log.path, "utf8");
    const lines = raw.trimEnd().split("\n");
    assert.equal(lines.length, 3);

    const events = await readEvents(log.path);
    assert.deepEqual(
      events.map((e) => e.seq),
      [1, 2, 3],
    );
    assert.deepEqual(
      events.map((e) => e.type),
      ["run_started", "plan_proposed", "run_finished"],
    );
    assert.ok(events.every((e) => e.runId === "run-test-1"));
    assert.equal(events[0]?.ts, "2026-11-29T09:40:00.000Z");
    assert.equal(events[0]?.data.repoPath, "fixtures/x");
  });
});

test("openRunLog：指定已有 runId 时 seq 接着已有文件递增", async () => {
  await withTmp(async (dir) => {
    const runsDir = join(dir, "runs");
    const first = await openRunLog({ runsDir, runId: "run-resume-1" });
    await first.append("run_started", { task: "修复" });
    await first.append("run_finished", { verdict: "fail" });

    const second = await openRunLog({ runsDir, runId: "run-resume-1" });
    await second.append("run_resumed", { cursor: 1 });

    const events = await readEvents(second.path);
    assert.deepEqual(
      events.map((event) => event.seq),
      [1, 2, 3],
    );
    assert.equal(events[2]?.type, "run_resumed");
  });
});

test("openRunLog：不指定 runId 时自动生成，同目录两次运行不同", async () => {
  await withTmp(async (dir) => {
    const runsDir = join(dir, "runs");
    const a = await openRunLog({ runsDir });
    const b = await openRunLog({ runsDir });
    assert.match(a.runId, /^\d{8}-\d{6}-[0-9a-f]{6}$/);
    assert.notEqual(a.runId, b.runId);
    assert.ok(a.path.endsWith(`${a.runId}/run.jsonl`));
  });
});

test("append 之后文件是合法 JSONL，每行一个对象", async () => {
  await withTmp(async (dir) => {
    const log = await openRunLog({ runsDir: join(dir, "runs"), runId: "r" });
    await log.append("step_started", { stepId: "step-1", attempt: 1 });
    const raw = await readFile(log.path, "utf8");
    for (const line of raw.trimEnd().split("\n")) {
      const parsed: unknown = JSON.parse(line);
      assert.equal(typeof parsed, "object");
    }
  });
});

test("readEvents：坏行报 LogError 并带行号，不静默跳过", async () => {
  await withTmp(async (dir) => {
    const path = join(dir, "run.jsonl");
    const good = JSON.stringify({
      seq: 1,
      ts: "2026-11-29T09:40:00.000Z",
      runId: "r",
      type: "run_started",
      data: {},
    });
    await writeFile(path, `${good}\n{"seq":2,"broken":true}\n`, "utf8");
    await assert.rejects(
      () => readEvents(path),
      (error: unknown) => error instanceof LogError && /第 2 行/.test(error.message),
      "坏行必须指出行号",
    );
  });
});

test("readEvents：未定义的事件类型报错（防止日志里混入自由文本）", async () => {
  await withTmp(async (dir) => {
    const path = join(dir, "run.jsonl");
    await writeFile(
      path,
      `${JSON.stringify({ seq: 1, ts: "t", runId: "r", type: "hello", data: {} })}\n`,
      "utf8",
    );
    await assert.rejects(
      () => readEvents(path),
      (error: unknown) => error instanceof LogError,
    );
  });
});

test("formatEvent：确定性输出，可直接用于 replay", async () => {
  await withTmp(async (dir) => {
    const log = await openRunLog({ runsDir: join(dir, "runs"), runId: "r" });
    await log.append("test_run", { command: "npm test", passed: false });
    const events = await readEvents(log.path);
    const event = events[0];
    assert.ok(event);
    assert.equal(
      formatEvent(event),
      '#001 [test_run] {"command":"npm test","passed":false}',
    );
  });
});

test("replay 只读文件，不依赖模型或网络（读两次结果相同）", async () => {
  await withTmp(async (dir) => {
    const log = await openRunLog({ runsDir: join(dir, "runs"), runId: "r" });
    await log.append("run_started", { task: "t" });
    const first = (await readEvents(log.path)).map(formatEvent);
    const second = (await readEvents(log.path)).map(formatEvent);
    assert.deepEqual(first, second);
  });
});
