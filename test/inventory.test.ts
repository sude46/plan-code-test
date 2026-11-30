import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildInventory } from "../src/context/inventory.ts";

async function withRepo(fn: (repo: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "pct-inv-"));
  const repo = join(root, "repo");
  try {
    await mkdir(join(repo, "src", "deep", "nested"), { recursive: true });
    await mkdir(join(repo, "test"), { recursive: true });
    await mkdir(join(repo, "node_modules", "dep"), { recursive: true });
    await mkdir(join(repo, "target"), { recursive: true });
    await writeFile(join(repo, "package.json"), JSON.stringify({
      name: "demo",
      scripts: { test: "node --test", build: "tsc -p ." },
      dependencies: { zod: "^4.0.0" },
      devDependencies: { typescript: "^7.0.0" },
    }, null, 2));
    await writeFile(join(repo, "src", "math.ts"), "export function add(a: number, b: number) { return a + b; }\n");
    await writeFile(join(repo, "src", "deep", "nested", "util.ts"), "export const util = () => 1;\n");
    await writeFile(join(repo, "test", "math.test.ts"), "import { add } from '../src/math.ts';\n");
    await writeFile(join(repo, "node_modules", "dep", "index.js"), "// dep\n");
    await writeFile(join(repo, "target", "x.js"), "// build\n");
    await fn(repo);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("inventory：包含深层文件，排除 node_modules / target", async () => {
  await withRepo(async (repo) => {
    const inventory = await buildInventory(repo);
    const paths = inventory.files.map((file) => file.path);
    assert.ok(paths.includes("src/deep/nested/util.ts"), "深层文件必须可见");
    assert.ok(!paths.some((path) => path.startsWith("node_modules/")));
    assert.ok(!paths.some((path) => path.startsWith("target/")));
    assert.ok(paths.includes("test/math.test.ts"));
  });
});

test("inventory：文件带行数与顶层符号", async () => {
  await withRepo(async (repo) => {
    const inventory = await buildInventory(repo);
    const math = inventory.files.find((file) => file.path === "src/math.ts");
    assert.ok(math);
    assert.equal(math.lines, 1);
    assert.ok(math.symbols.some((symbol) => symbol.includes("add")));
  });
});

test("inventory：签名与测试脚手架进入 InventoryFile", async () => {
  await withRepo(async (repo) => {
    await writeFile(
      join(repo, "src", "ReviewService.java"),
      [
        "public class ReviewService {",
        "  public ReviewService(Repo repo, Clock clock,",
        "      NotificationService notifications) { }",
        "  public CreatorVideo decide(Actor actor, long id, long round, ReviewDecision decision) { return null; }",
        "}",
      ].join("\n"),
    );
    await writeFile(
      join(repo, "test", "review.test.ts"),
      ['@BeforeEach void reset() {', '  database.update("DELETE FROM notification");', "}"].join("\n"),
    );

    const inventory = await buildInventory(repo);
    const review = inventory.files.find((file) => file.path === "src/ReviewService.java");
    assert.ok(review);
    assert.ok(
      review.signatures.some((line) =>
        line.includes("decide(Actor actor, long id, long round, ReviewDecision decision)"),
      ),
      review.signatures.join("\n"),
    );
    const test = inventory.files.find((file) => file.path === "test/review.test.ts");
    assert.ok(test);
    assert.ok(test.testPatterns.some((line) => line.includes("@BeforeEach")));
    assert.ok(test.testPatterns.some((line) => line.includes("DELETE FROM")));
  });
});

test("inventory：migration DDL 与测试配置进入 schemas", async () => {
  await withRepo(async (repo) => {
    await mkdir(join(repo, "backend/src/main/resources/db/migration"), { recursive: true });
    await mkdir(join(repo, "backend/src/test/resources"), { recursive: true });
    await writeFile(
      join(repo, "backend/src/main/resources/db/migration/V17__notifications.sql"),
      [
        "CREATE TABLE notification (",
        "  id BIGINT NOT NULL AUTO_INCREMENT,",
        "  user_id BIGINT NOT NULL,",
        "  type VARCHAR(16) NOT NULL,",
        "  title VARCHAR(120) NOT NULL,",
        "  created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),",
        "  PRIMARY KEY (id)",
        ");",
      ].join("\n"),
    );
    await writeFile(
      join(repo, "backend/src/test/resources/application-test.yml"),
      "spring:\n  datasource:\n    url: jdbc:h2:mem:test\n",
    );

    const inventory = await buildInventory(repo);
    const migration = inventory.schemas.find((schema) =>
      schema.path.endsWith("V17__notifications.sql"),
    );
    assert.ok(migration);
    assert.match(migration.excerpt, /notification\(id, user_id, type, title, created_at\)/);
    assert.ok(
      inventory.schemas.some((schema) => schema.path.endsWith("application-test.yml")),
    );
  });
});

test("inventory：HTML/JSONL 输入进入 artifacts 画像", async () => {
  await withRepo(async (repo) => {
    await mkdir(join(repo, "data"), { recursive: true });
    await writeFile(
      join(repo, "data", "page.html"),
      '<div class="skill-name">技能</div><div class="skill-desc">描述</div>',
    );
    await writeFile(join(repo, "data", "rows.jsonl"), '{"doc_id":"a","subject":"甲"}\n');

    const inventory = await buildInventory(repo);
    const html = inventory.artifacts?.find((profile) => profile.path === "data/page.html");
    const rows = inventory.artifacts?.find((profile) => profile.path === "data/rows.jsonl");
    assert.ok(html);
    assert.match(html.excerpt, /skill-name×1/u);
    assert.ok(rows);
    assert.match(rows.excerpt, /doc_id/u);
  });
});

test("inventory：构建配置与 verify 候选", async () => {
  await withRepo(async (repo) => {
    const inventory = await buildInventory(repo);
    assert.ok(inventory.buildConfigs.some((config) => config.path === "package.json"));
    assert.deepEqual(inventory.verifyCandidates, ["npm run build", "npm test"]);
    assert.equal(inventory.testFileCount, 1);
    assert.equal(inventory.hasTests, true);
  });
});

test("inventory：超过文件上限时截断并报告", async () => {
  await withRepo(async (repo) => {
    const inventory = await buildInventory(repo, { maxFiles: 2 });
    assert.equal(inventory.files.length, 2);
    assert.equal(inventory.truncated, true);
  });
});

test("inventory：没有 package.json 时 verify 候选为空", async () => {
  await withRepo(async (repo) => {
    await rm(join(repo, "package.json"));
    const inventory = await buildInventory(repo);
    assert.deepEqual(inventory.verifyCandidates, []);
    assert.equal(inventory.hasTests, true);
  });
});

test("inventory：references 能标出引用该文件的位置", async () => {
  await withRepo(async (repo) => {
    const inventory = await buildInventory(repo);
    const math = inventory.files.find((file) => file.path === "src/math.ts");
    assert.ok(math?.references.includes("test/math.test.ts"));
  });
});
