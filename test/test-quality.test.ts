import test from "node:test";
import assert from "node:assert/strict";

import { formatCheckObservation, looksLikeSetupFailure } from "../src/graph/test-quality.ts";

test("test-quality：SQL/登录 setup 错误不能当成有效红测试", () => {
  assert.equal(
    looksLikeSetupFailure("PreparedStatementCallback; bad SQL grammar [SELECT count FROM notification]"),
    true,
  );
  assert.equal(
    looksLikeSetupFailure("org.h2.jdbc.JdbcSQLSyntaxErrorException: Syntax error in SQL statement"),
    true,
  );
  assert.equal(
    looksLikeSetupFailure("Status expected:<200> but was:<401>"),
    true,
  );
  assert.equal(
    looksLikeSetupFailure("ERROR at setup of TestX.test_y\nKeyError: 'access_token'"),
    true,
  );
  assert.equal(
    looksLikeSetupFailure("sqlalchemy.exc.IntegrityError: UNIQUE constraint failed: users.email"),
    true,
  );
});

test("formatCheckObservation：失败用例优先，长 warning 不会挤掉 FAILED", () => {
  const observation = formatCheckObservation({
    command: "pytest",
    exitCode: 1,
    passed: false,
    failures: [
      { test: "tests/integration/test_import_api.py::test_x", message: "expected 2 but was 1" },
    ],
    durationMs: 1,
    output: "warning\n".repeat(2000),
  });
  assert.match(observation, /test_import_api\.py::test_x/);
  assert.match(observation, /expected 2 but was 1/);
  assert.ok(observation.length < 2000);
});

test("test-quality：普通断言失败仍是有效红测试", () => {
  assert.equal(
    looksLikeSetupFailure("expected: <2> but was: <1> at FollowTest.test:42"),
    false,
  );
  assert.equal(looksLikeSetupFailure(""), false);
  assert.equal(looksLikeSetupFailure(undefined), false);
});
