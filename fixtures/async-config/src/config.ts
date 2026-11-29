export interface AppConfig {
  name: string;
}

export function loadConfig(raw: string): AppConfig {
  const parsed = JSON.parse(raw) as { name?: unknown };
  if (typeof parsed.name !== "string") {
    throw new Error("name 缺失");
  }
  return { name: parsed.name };
}
