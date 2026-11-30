import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { profileArtifacts, renderArtifactIndex } from "../src/context/artifacts.ts";

async function withRepo(fn: (repo: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "pct-artifact-"));
  const repo = join(root, "repo");
  try {
    await mkdir(join(repo, "data"), { recursive: true });
    await mkdir(join(repo, "src"), { recursive: true });
    await writeFile(
      join(repo, "data", "page.html"),
      [
        "<html><body>",
        '<div class="skill-name">雾我无相</div>',
        '<div class="skill-name">空山入障</div>',
        '<p class="skill-desc">描述一</p>',
        '<p class="skill-desc">描述二</p>',
        '<ul class="equip-list" data-item="1423|1233"></ul>',
        '<ul class="equip-list" data-item="1240|1227"></ul>',
        '<div class="sugg-u1" data-ming="1514|3515"></div>',
        "</body></html>",
      ].join("\n"),
    );
    await writeFile(
      join(repo, "data", "rows.jsonl"),
      [
        '{"doc_id":"hero_1_basic","subject":"甲","type":"英雄"}',
        '{"doc_id":"hero_1_skill_0","subject":"甲","type":"技能"}',
        "",
      ].join("\n"),
    );
    await writeFile(join(repo, "data", "table.csv"), "id,name,score\n1,甲,10\n2,乙,20\n");
    await writeFile(join(repo, "data", "config.json"), '{"name":"demo","items":[1,2]}');
    await fn(repo);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("artifacts：HTML 画像包含重复 class 与 data-* 样例", async () => {
  await withRepo(async (repo) => {
    const profiles = await profileArtifacts(repo, [
      "data/page.html",
      "src/ignore.ts",
    ]);
    assert.equal(profiles.length, 1);
    const html = profiles[0];
    assert.equal(html?.kind, "html");
    assert.match(html?.excerpt ?? "", /skill-name×2/u);
    assert.match(html?.excerpt ?? "", /skill-desc×2/u);
    assert.match(html?.excerpt ?? "", /equip-list×2/u);
    assert.match(html?.excerpt ?? "", /data-item×2/u);
    assert.match(html?.excerpt ?? "", /data-ming×1/u);
    assert.match(html?.excerpt ?? "", /1423\|1233/u);
  });
});

test("artifacts：JSONL/CSV/JSON 画像包含字段与样本", async () => {
  await withRepo(async (repo) => {
    const profiles = await profileArtifacts(repo, [
      "data/rows.jsonl",
      "data/table.csv",
      "data/config.json",
    ]);
    const byPath = new Map(profiles.map((profile) => [profile.path, profile]));
    assert.match(byPath.get("data/rows.jsonl")?.excerpt ?? "", /doc_id/u);
    assert.match(byPath.get("data/rows.jsonl")?.excerpt ?? "", /subject/u);
    assert.match(byPath.get("data/table.csv")?.excerpt ?? "", /id \| name \| score/u);
    assert.match(byPath.get("data/config.json")?.excerpt ?? "", /name/u);
    assert.match(byPath.get("data/config.json")?.excerpt ?? "", /items/u);
  });
});

test("artifacts：优先 data 目录，最多 maxFiles 个，排除测试文件", async () => {
  await withRepo(async (repo) => {
    await writeFile(join(repo, "src", "noise.html"), '<div class="noise"></div>');
    const profiles = await profileArtifacts(repo, [
      "src/noise.html",
      "data/page.html",
      "data/rows.jsonl",
      "data/table.csv",
    ], { maxFiles: 2 });
    assert.deepEqual(profiles.map((profile) => profile.path), ["data/page.html", "data/rows.jsonl"]);
  });
});

test("renderArtifactIndex：空画像不出段落，非空带路径与结构", async () => {
  assert.equal(renderArtifactIndex([]), "");
  const text = renderArtifactIndex([
    { path: "data/page.html", kind: "html", excerpt: "class：skill-name×5" },
  ]);
  assert.match(text, /data\/page\.html/u);
  assert.match(text, /skill-name×5/u);
  assert.match(text, /不要猜字段\/选择器/u);
});
