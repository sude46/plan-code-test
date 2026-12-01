import test from "node:test";
import assert from "node:assert/strict";

import { redactSecrets } from "../src/log/redact.ts";

test("redactSecrets：隐藏 KEY/TOKEN/SECRET 赋值", () => {
  assert.equal(
    redactSecrets("JWT_SECRET=abc123 python -m pytest"),
    "JWT_SECRET=*** python -m pytest",
  );
  assert.equal(
    redactSecrets("cd backend && API_TOKEN=xyz npm test"),
    "cd backend && API_TOKEN=*** npm test",
  );
  assert.equal(
    redactSecrets("DATA_ENCRYPTION_KEY='quoted' command"),
    "DATA_ENCRYPTION_KEY=*** command",
  );
  assert.equal(redactSecrets("node --test test/a.test.ts"), "node --test test/a.test.ts");
});
