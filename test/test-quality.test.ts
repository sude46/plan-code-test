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

test("formatCheckObservation：抽取 pytest FAILURES 段，warning 不挤掉断言", () => {
  const observation = formatCheckObservation({
    command: "pytest",
    exitCode: 1,
    passed: false,
    failures: [{ test: "tests/integration/test_import_api.py::test_x", message: "" }],
    durationMs: 1,
    output: [
      "warning line\n".repeat(2000),
      "=================================== FAILURES ===================================",
      "def test_x():",
      ">       assert 1000.0 == 1400.0",
      "E       AssertionError: assert 1000.0 == 1400.0",
      "=========================== short test summary info ============================",
      "FAILED tests/integration/test_import_api.py::test_x",
      "warning line\n".repeat(2000),
    ].join("\n"),
  });
  assert.match(observation, /test_import_api\.py::test_x/);
  assert.match(observation, /assert 1000\.0 == 1400\.0/);
  assert.ok(observation.length < 6000);
});

test("test-quality：普通断言失败仍是有效红测试", () => {
  assert.equal(
    looksLikeSetupFailure("expected: <2> but was: <1> at FollowTest.test:42"),
    false,
  );
  assert.equal(looksLikeSetupFailure(""), false);
  assert.equal(looksLikeSetupFailure(undefined), false);
});
