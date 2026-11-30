/**
 * bootstrap 红-绿的“测试质量”判断。
 *
 * 红-绿只要求新测试在基线上失败；但 SQL 语法错误、登录 401 这类 setup 失败
 * 也会失败，这不是有效红。它们应判 INVALID_TEST，回 bootstrap 修测试。
 */
const SETUP_FAILURE =
  /BadSqlGrammar|bad SQL grammar|JdbcSQLSyntaxErrorException|SQLSyntaxErrorException|Syntax error in SQL statement|Status expected:<200> but was:<401>|401 Unauthorized|ERROR at setup of|KeyError: ['"]access_token['"]|IntegrityError|UNIQUE constraint failed|Duplicate entry/iu;

export function looksLikeSetupFailure(output: string | undefined): boolean {
  if (output === undefined || output === "") return false;
  return SETUP_FAILURE.test(output);
}
