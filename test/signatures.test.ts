import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  extractSignatures,
  extractTestPatterns,
  findSymbols,
} from "../src/context/signatures.ts";

const JAVA = [
  "package com.creator.video.application;",
  "public class ReviewService {",
  "  public ReviewService(Repo repo, Clock clock,",
  "      NotificationService notifications) {",
  "  }",
  "  public CreatorVideo decide(Actor actor, long id, long version,",
  "      long round, ReviewDecision decision) {",
  "    if (actor == null) { return null; }",
  "    return videos.decide(actor, id);",
  "  }",
  "  private void active(Actor actor) { }",
  "}",
].join("\n");

const TS = [
  "export async function loadConfig(path: string,",
  "  env: Record<string, string>): Promise<Config> {",
  "  return {} as Config;",
  "}",
  "export const add = (a: number, b: number): number => a + b;",
].join("\n");

const PY = [
  "async def load(path: str,",
  "    *, strict: bool = False) -> Config:",
  "    return Config()",
].join("\n");

test("signatures：Java 多行构造器与方法参数都能抽出来", () => {
  const signatures = extractSignatures("ReviewService.java", JAVA);
  assert.ok(
    signatures.some((line) =>
      line.includes("ReviewService(Repo repo, Clock clock, NotificationService notifications)"),
    ),
    signatures.join("\n"),
  );
  assert.ok(
    signatures.some((line) =>
      line.includes(
        "decide(Actor actor, long id, long version, long round, ReviewDecision decision)",
      ),
    ),
    signatures.join("\n"),
  );
  assert.ok(!signatures.some((line) => line.includes("if (actor")));
});

test("signatures：TS 函数与箭头函数", () => {
  const signatures = extractSignatures("config.ts", TS);
  assert.ok(
    signatures.some((line) =>
      line.includes("loadConfig(path: string, env: Record<string, string>): Promise<Config>"),
    ),
    signatures.join("\n"),
  );
  assert.ok(
    signatures.some((line) => line.includes("add = (a: number, b: number): number")),
    signatures.join("\n"),
  );
});

test("signatures：Python 多行 def", () => {
  const signatures = extractSignatures("config.py", PY);
  assert.ok(
    signatures.some((line) => line.includes("def load(path: str, *, strict: bool = False) -> Config")),
    signatures.join("\n"),
  );
});

test("signatures：测试脚手架行包含登录/Actor/清理", () => {
  const patterns = extractTestPatterns(
    [
      "@BeforeEach void reset() {",
      '  database.update("DELETE FROM notification");',
      "  Actor a = new Actor(1L, \"a\", Role.USER);",
      "  void login() { }",
      "}",
    ].join("\n"),
  );
  assert.ok(patterns.some((line) => line.includes("@BeforeEach")));
  assert.ok(patterns.some((line) => line.includes("DELETE FROM")));
  assert.ok(patterns.some((line) => line.includes("Actor")));
  assert.ok(patterns.some((line) => line.includes("login")));
});

test("findSymbols：按方法名查签名，查不到返回空", async () => {
  const root = await mkdtemp(join(tmpdir(), "pct-sig-"));
  const repo = join(root, "repo");
  try {
    await mkdir(join(repo, "src"), { recursive: true });
    await writeFile(join(repo, "src", "ReviewService.java"), JAVA);
    const files = ["src/ReviewService.java"];
    const hit = await findSymbols(repo, files, "decide");
    assert.equal(hit[0]?.path, "src/ReviewService.java");
    assert.match(hit[0]?.signature ?? "", /decide\(Actor actor, long id/);
    assert.deepEqual(await findSymbols(repo, files, "approve"), []);

    // 传类名应返回该类的全部方法，而不是只剩构造器。
    const byClass = await findSymbols(repo, files, "ReviewService");
    assert.ok(
      byClass.some((item) => item.signature.includes("decide(")),
      byClass.map((item) => item.signature).join("\n"),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
