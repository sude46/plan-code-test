import test from "node:test";
import assert from "node:assert/strict";

import { looksLikeSetupFailure } from "../src/graph/test-quality.ts";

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

test("test-quality：普通断言失败仍是有效红测试", () => {
  assert.equal(
    looksLikeSetupFailure("expected: <2> but was: <1> at FollowTest.test:42"),
    false,
  );
  assert.equal(looksLikeSetupFailure(""), false);
  assert.equal(looksLikeSetupFailure(undefined), false);
});
