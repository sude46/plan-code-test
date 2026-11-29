/**
 * 按 manifest 抓取 T3 评测用的英雄详情页（不入库）。
 * 用法：node scripts/fetch-wzry-fixtures.ts
 * 校验 sha256；页面结构/内容变化会直接报错，不静默通过。
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

interface Page { id: number; slug: string; file: string; url: string; sha256: string }

const manifest = JSON.parse(await readFile("evals/wzry-pages.json", "utf8")) as { pages: Page[] };
const outDir = join("fixtures", "wzry-pages");
await mkdir(outDir, { recursive: true });

let failed = 0;
for (const page of manifest.pages) {
  const response = await fetch(page.url, {
    headers: { "User-Agent": "Mozilla/5.0" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    console.error(`FAIL ${page.file}: HTTP ${response.status}`);
    failed += 1;
    continue;
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== page.sha256) {
    console.error(`FAIL ${page.file}: sha256 不匹配（页面已变化）`);
    failed += 1;
    continue;
  }
  const target = join(outDir, page.file);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes);
  console.log(`ok   ${page.file}`);
}
process.exit(failed === 0 ? 0 : 1);
