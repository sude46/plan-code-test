/**
 * PR/报告里可能包含验收命令；命令里常带 KEY=xxx、TOKEN=xxx。
 * 分享前做一次粗粒度脱敏，避免把测试密钥/真实密钥带出去。
 */
const SECRET_ASSIGNMENT =
  /\b([A-Z][A-Z0-9_]*(?:SECRET|KEY|TOKEN|PASSWORD|PASSWD)[A-Z0-9_]*)=(?:'[^']*'|"[^"]*"|[^\s"'&;]+)/gu;

export function redactSecrets(text: string): string {
  return text.replace(SECRET_ASSIGNMENT, "$1=***");
}
