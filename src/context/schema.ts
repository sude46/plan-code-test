/**
 * Schema/DDL 索引：把 migration 的建表摘要和测试配置压成一段文本，
 * 同时给 planner 和 coder 用，避免模型发明列名/SQL 方言。
 */
import type { BuildConfig } from "./inventory.ts";

export function renderSchemaIndex(schemas: readonly BuildConfig[], maxChars = 6000): string {
  const lines: string[] = [];
  const ddl = schemas
    .filter((schema) => schema.path.toLowerCase().endsWith(".sql"))
    .map((schema) => schema.excerpt)
    .join("; ");
  if (ddl !== "") lines.push(ddl);

  const configs = schemas.filter(
    (schema) => !schema.path.toLowerCase().endsWith(".sql"),
  );
  for (const config of configs.slice(0, 5)) {
    lines.push(`${config.path}: ${config.excerpt.replace(/\n/gu, " ; ")}`);
  }

  const text = lines.join("\n");
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n…（已截断）`;
}
