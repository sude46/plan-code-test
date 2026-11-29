import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { findBootstrapTemplate } from "../src/context/template.ts";
import type { PlanStep } from "../src/protocol/schema.ts";

const VIDEO_TEST = [
  "package com.creator.video;",
  "class FollowIntegrationTest {",
  "  @BeforeEach void reset() { database.update(\"DELETE FROM notification\"); }",
  "  private Actor actor(String name) { return new Actor(1L, name, Role.USER); }",
  "  void login() { /* login helper */ }",
  "  void test() { follows.follow(actor(\"a\"), 2L); }",
  "}",
].join("\n");

const TARGET = "backend/src/test/java/com/creator/video/FollowThrottleIntegrationTest.java";

function bootstrapStep(): PlanStep {
  return {
    id: "boot",
    kind: "bootstrap",
    title: "补关注节流测试",
    files: [TARGET],
    intent: "补一个关注通知节流测试",
    estNewLines: 40,
  };
}

async function withRepo(fn: (repo: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "pct-template-"));
  const repo = join(root, "repo");
  try {
    await mkdir(join(repo, "backend/src/test/java/com/creator/video"), { recursive: true });
    await mkdir(join(repo, "backend/src/test/java/com/creator/identity"), { recursive: true });
    await writeFile(
      join(repo, "backend/src/test/java/com/creator/video/FollowIntegrationTest.java"),
      VIDEO_TEST,
    );
    await writeFile(
      join(repo, "backend/src/test/java/com/creator/video/AnalyticsIntegrationTest.java"),
      "package com.creator.video;\nclass AnalyticsIntegrationTest {}\n",
    );
    await writeFile(
      join(repo, "backend/src/test/java/com/creator/identity/IdentityIntegrationTest.java"),
      "package com.creator.identity;\nclass IdentityIntegrationTest { void login() {} }\n",
    );
    await fn(repo);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("C：bootstrap 选择同包已有集成测试当模板", async () => {
  await withRepo(async (repo) => {
    const template = await findBootstrapTemplate({
      repoPath: repo,
      task: "关注通知节流",
      step: bootstrapStep(),
      files: [
        TARGET,
        "backend/src/test/java/com/creator/video/FollowIntegrationTest.java",
        "backend/src/test/java/com/creator/video/AnalyticsIntegrationTest.java",
        "backend/src/test/java/com/creator/identity/IdentityIntegrationTest.java",
      ],
    });

    assert.equal(
      template?.path,
      "backend/src/test/java/com/creator/video/FollowIntegrationTest.java",
    );
    assert.match(template?.content ?? "", /new Actor/);
    assert.match(template?.content ?? "", /DELETE FROM/);
    assert.match(template?.content ?? "", /@BeforeEach/);
  });
});

test("C：没有同包测试时不跨包拿模板", async () => {
  await withRepo(async (repo) => {
    const template = await findBootstrapTemplate({
      repoPath: repo,
      task: "关注通知节流",
      step: bootstrapStep(),
      files: [
        TARGET,
        "backend/src/test/java/com/creator/identity/IdentityIntegrationTest.java",
      ],
    });
    assert.equal(template, undefined);
  });
});

test("C：不会把 bootstrap 目标测试自己当模板", async () => {
  await withRepo(async (repo) => {
    const template = await findBootstrapTemplate({
      repoPath: repo,
      task: "关注通知节流",
      step: bootstrapStep(),
      files: [TARGET],
    });
    assert.equal(template, undefined);
  });
});
