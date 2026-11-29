import test from "node:test";
import assert from "node:assert/strict";

import { parseCodeBlocks } from "../src/protocol/blocks.ts";

test("blocks：解析带 path/op 的原始代码围栏", () => {
  const text = [
    "```python path=ingest/a.py op=create",
    "def f():",
    "    pass",
    "```",
    "",
    "```python path=ingest/a.py op=append",
    "def g():",
    "    return 1",
    "```",
  ].join("\n");
  const { blocks, errors } = parseCodeBlocks(text);
  assert.deepEqual(errors, []);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0]?.path, "ingest/a.py");
  assert.equal(blocks[0]?.op, "create");
  assert.match(blocks[0]?.content ?? "", /def f\(\):/);
  assert.match(blocks[1]?.content ?? "", /return 1/);
});

test("blocks：没有 path 的围栏只是示例，忽略", () => {
  const text = ["```json", '{"a":1}', "```"].join("\n");
  assert.deepEqual(parseCodeBlocks(text), { blocks: [], errors: [] });
});

test("blocks：非法路径 / 不支持的 op 记错误，不产生块", () => {
  const text = [
    "```python path=../etc/passwd op=create",
    "x",
    "```",
    "```python path=ingest/a.py op=replace",
    "x",
    "```",
  ].join("\n");
  const { blocks, errors } = parseCodeBlocks(text);
  assert.equal(blocks.length, 0);
  assert.equal(errors.length, 2);
});

test("blocks：内容保留换行与缩进（不做任何转义处理）", () => {
  const text = ["```ts path=src/a.ts op=create", "const s = `a\\nb`;", "```"].join("\n");
  const { blocks } = parseCodeBlocks(text);
  assert.equal(blocks[0]?.content, "const s = `a\\nb`;\n");
});

test("blocks：op=replace + lines 解析为行范围", () => {
  const text = ["```python path=scripts/a.py op=replace lines=3-5", "new body", "```"].join("\n");
  const { blocks, errors } = parseCodeBlocks(text);
  assert.deepEqual(errors, []);
  assert.equal(blocks[0]?.op, "replace");
  assert.equal(blocks[0]?.lineStart, 3);
  assert.equal(blocks[0]?.lineEnd, 5);
});

test("blocks：replace 缺 lines 报错", () => {
  const text = ["```python path=scripts/a.py op=replace", "x", "```"].join("\n");
  const { blocks, errors } = parseCodeBlocks(text);
  assert.equal(blocks.length, 0);
  assert.equal(errors.length, 1);
});
