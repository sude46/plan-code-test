import type { VerifyResult } from "../protocol/schema.ts";

/**
 * step 内自检的 observation：先列失败用例，再放输出尾部。
 * pytest 的长 warning 经常把真正的 FAILED 行挤出 tail，不能让 coder 盲修。
 */
export function formatCheckObservation(
  result: VerifyResult,
  maxOutputChars = 1200,
): string {
  const failures = result.failures
    .slice(0, 12)
    .map((failure) => `- ${failure.test}${failure.message ? `：${failure.message}` : ""}`);
  const output = result.output ?? "";
  const failureSection = selectFailureSection(output);
  const tail = output.slice(-maxOutputChars);
  return [...failures, failureSection, failureSection === "" ? tail : ""]
    .filter((line) => line !== "")
    .join("\n")
    .slice(0, 6000);
}

/** pytest/Node/Maven 的失败详情常在输出中段，不能只截 tail。 */
function selectFailureSection(output: string): string {
  const markers = [
    /^=+ FAILURES =+/m,
    /^✖ failing tests:/m,
    /^\[ERROR\]/m,
  ];
  for (const marker of markers) {
    const match = marker.exec(output);
    if (match === null) continue;
    const rest = output.slice(match.index);
    const end = rest.search(/^=+ (short test summary info|warnings summary)/m);
    return (end > 0 ? rest.slice(0, end) : rest).slice(0, 4000);
  }
  return "";
}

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
