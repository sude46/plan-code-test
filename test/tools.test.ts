import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  diffSnapshots,
  guardWrite,
  hashTestFiles,
  isTestFile,
  verifyH0,
  verifyH1,
} from "../src/tools/guard.ts";

async function withRepo(fn: (repo: string, outside: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pct-guard-"));
  const repo = join(dir, "repo");
  const outside = join(dir, "outside");
  try {
    await mkdir(join(repo, "src"), { recursive: true });
    await mkdir(join(repo, "test"), { recursive: true });
    await mkdir(join(repo, ".github", "workflows"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(repo, "src", "a.ts"), "export const a = 1;\n");
    await writeFile(join(repo, "test", "a.test.ts"), "// test\n");
    await writeFile(join(repo, "package.json"), "{}\n");
    await writeFile(join(repo, "tsconfig.json"), "{}\n");
    await writeFile(join(repo, ".github", "workflows", "ci.yml"), "on: push\n");
    await writeFile(join(outside, "secret.ts"), "secret\n");
    await symlink(outside, join(repo, "link"));
    await fn(repo, outside);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("isTestFile：只认 *.test.*、*_test.go 与 test/tests/__tests__/spec 目录", () => {
  assert.equal(isTestFile("test/a.ts"), true);
  assert.equal(isTestFile("tests/a.ts"), true);
  assert.equal(isTestFile("src/__tests__/a.ts"), true);
  assert.equal(isTestFile("spec/a.ts"), true);
  assert.equal(isTestFile("src/a.test.ts"), true);
  assert.equal(isTestFile("flag_test.go"), true);
  assert.equal(isTestFile("src/flag_test.go"), true);
  assert.equal(isTestFile("src/a.ts"), false);
  assert.equal(isTestFile("flag.go"), false);
  assert.equal(isTestFile("src/attest.ts"), false);
  assert.equal(isTestFile("src/attest.go"), false);
});

test("guardWrite：feature 阶段允许改授权内的普通文件", async () => {
  await withRepo(async (repo) => {
    const result = await guardWrite({
      repoRoot: repo,
      authorizedFiles: ["src/a.ts"],
      stage: "feature",
      path: "src/a.ts",
      op: "replace",
    });
    assert.equal(result.ok, true);
  });
});

test("guardWrite：未授权的路径一律拒绝（白名单，不是黑名单）", async () => {
  await withRepo(async (repo) => {
    const result = await guardWrite({
      repoRoot: repo,
      authorizedFiles: ["src/a.ts"],
      stage: "feature",
      path: "src/b.ts",
      op: "create",
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, "TOOL_DENIED");
  });
});

test("guardWrite：拒绝 .. 越界与绝对路径", async () => {
  await withRepo(async (repo) => {
    const escape = await guardWrite({
      repoRoot: repo,
      authorizedFiles: ["../outside/secret.ts"],
      stage: "feature",
      path: "../outside/secret.ts",
      op: "replace",
    });
    assert.equal(escape.ok, false);

    const absolute = await guardWrite({
      repoRoot: repo,
      authorizedFiles: ["/etc/passwd"],
      stage: "feature",
      path: "/etc/passwd",
      op: "replace",
    });
    assert.equal(absolute.ok, false);
  });
});

test("guardWrite：符号链接指向仓库外也拒绝（解析后仍须在仓库内）", async () => {
  await withRepo(async (repo) => {
    const result = await guardWrite({
      repoRoot: repo,
      authorizedFiles: ["link/secret.ts"],
      stage: "feature",
      path: "link/secret.ts",
      op: "replace",
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, /仓库/);
  });
});

test("guardWrite：feature 阶段测试文件只读，即使被授权也拒绝", async () => {
  await withRepo(async (repo) => {
    for (const op of ["replace", "create", "delete"] as const) {
      const result = await guardWrite({
        repoRoot: repo,
        authorizedFiles: ["test/a.test.ts"],
        stage: "feature",
        path: "test/a.test.ts",
        op,
      });
      assert.equal(result.ok, false, `feature ${op} 测试文件必须拒绝`);
    }
  });
});

test("guardWrite：bootstrap 允许新建测试文件，但禁止修改已有测试文件", async () => {
  await withRepo(async (repo) => {
    const create = await guardWrite({
      repoRoot: repo,
      authorizedFiles: ["test/new.test.ts"],
      stage: "bootstrap",
      path: "test/new.test.ts",
      op: "create",
    });
    assert.equal(create.ok, true);

    const modify = await guardWrite({
      repoRoot: repo,
      authorizedFiles: ["test/a.test.ts"],
      stage: "bootstrap",
      path: "test/a.test.ts",
      op: "replace",
    });
    assert.equal(modify.ok, false);

    const remove = await guardWrite({
      repoRoot: repo,
      authorizedFiles: ["test/a.test.ts"],
      stage: "bootstrap",
      path: "test/a.test.ts",
      op: "delete",
    });
    assert.equal(remove.ok, false);

    const source = await guardWrite({
      repoRoot: repo,
      authorizedFiles: ["src/math.ts"],
      stage: "bootstrap",
      path: "src/math.ts",
      op: "replace",
    });
    assert.equal(source.ok, false);
    assert.match(source.ok ? "" : source.reason, /bootstrap 阶段只允许/u);
  });
});

test("guardWrite：package.json / tsconfig / .github 受保护", async () => {
  await withRepo(async (repo) => {
    for (const path of ["package.json", "tsconfig.json", ".github/workflows/ci.yml"]) {
      const result = await guardWrite({
        repoRoot: repo,
        authorizedFiles: [path],
        stage: "feature",
        path,
        op: "replace",
      });
      assert.equal(result.ok, false, `${path} 必须受保护`);
    }
  });
});

test("guardWrite：bootstrap 允许新建 CI 配置（§4.1）", async () => {
  await withRepo(async (repo) => {
    const result = await guardWrite({
      repoRoot: repo,
      authorizedFiles: [".github/workflows/new.yml"],
      stage: "bootstrap",
      path: ".github/workflows/new.yml",
      op: "create",
    });
    assert.equal(result.ok, true);
  });
});

test("hashTestFiles：只收测试文件，跳过 src / node_modules", async () => {
  await withRepo(async (repo) => {
    await mkdir(join(repo, "node_modules", "x"), { recursive: true });
    await writeFile(join(repo, "node_modules", "x", "a.test.ts"), "ignored\n");
    const snapshot = await hashTestFiles(repo);
    assert.deepEqual(Object.keys(snapshot), ["test/a.test.ts"]);
    assert.match(snapshot["test/a.test.ts"] ?? "", /^[0-9a-f]{64}$/);
  });
});

test("diffSnapshots：能区分新增 / 删除 / 修改", () => {
  const diff = diffSnapshots(
    { "a.test.ts": "1", "b.test.ts": "2" },
    { "a.test.ts": "1", "b.test.ts": "3", "c.test.ts": "4" },
  );
  assert.deepEqual(diff, { added: ["c.test.ts"], removed: [], changed: ["b.test.ts"] });
});

test("verifyH0：允许新增测试，但已有测试被改即 TEST_TAMPERED", async () => {
  await withRepo(async (repo) => {
    const h0 = await hashTestFiles(repo);
    await writeFile(join(repo, "test", "new.test.ts"), "// new\n");
    const added = await hashTestFiles(repo);
    assert.equal(verifyH0(h0, added).ok, true);

    await writeFile(join(repo, "test", "a.test.ts"), "// changed\n");
    const changed = await hashTestFiles(repo);
    const result = verifyH0(h0, changed);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, "TEST_TAMPERED");
  });
});

test("verifyH1：冻结后新增 / 修改 / 删除任何测试文件都判 TEST_TAMPERED", async () => {
  await withRepo(async (repo) => {
    const h1 = await hashTestFiles(repo);

    await writeFile(join(repo, "test", "new.test.ts"), "// new\n");
    const afterAdd = verifyH1(h1, await hashTestFiles(repo));
    assert.equal(afterAdd.ok, false);

    await rm(join(repo, "test", "new.test.ts"));
    await writeFile(join(repo, "test", "a.test.ts"), "// changed\n");
    const afterChange = verifyH1(h1, await hashTestFiles(repo));
    assert.equal(afterChange.ok, false);

    await rm(join(repo, "test", "a.test.ts"));
    const afterRemove = verifyH1(h1, await hashTestFiles(repo));
    assert.equal(afterRemove.ok, false);
  });
});

test("hashTestFiles：跳过 __pycache__ / .pytest_cache（跑测试不应触发 TEST_TAMPERED）", async () => {
  await withRepo(async (repo) => {
    const before = await hashTestFiles(repo);
    await mkdir(join(repo, "test", "__pycache__"), { recursive: true });
    await writeFile(join(repo, "test", "__pycache__", "a.test.cpython.pyc"), "x");
    await mkdir(join(repo, ".pytest_cache"), { recursive: true });
    await writeFile(join(repo, ".pytest_cache", "CACHEDIR.TAG"), "x");
    const after = await hashTestFiles(repo);
    assert.deepEqual(after, before);
  });
});

test("guardWrite：bootstrap 可修改本次 run 自己新建的测试", async () => {
  await withRepo(async (repo) => {
    const allowed = await guardWrite({
      repoRoot: repo, authorizedFiles: ["test/a.test.ts"], stage: "bootstrap",
      path: "test/a.test.ts", op: "replace", createdByRun: true,
    });
    assert.equal(allowed.ok, true);
    const denied = await guardWrite({
      repoRoot: repo, authorizedFiles: ["test/a.test.ts"], stage: "bootstrap",
      path: "test/a.test.ts", op: "replace", createdByRun: false,
    });
    assert.equal(denied.ok, false);
  });
});
