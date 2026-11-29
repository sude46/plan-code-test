/** 零配置入口：按仓库现有文件猜一条验收命令（docs/03-decisions.md D29）。 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export async function detectVerifyCommand(repoPath: string): Promise<string | undefined> {
  const pkg = await readJson(join(repoPath, "package.json"));
  const scripts = (pkg as { scripts?: Record<string, string> } | undefined)?.scripts;
  if (scripts?.test !== undefined) return "npm test";
  if (scripts?.build !== undefined) return "npm run build";

  const makefile = await read(join(repoPath, "Makefile"));
  if (makefile !== undefined && /^test\s*:/m.test(makefile)) return "make test";

  if ((await read(join(repoPath, "pom.xml"))) !== undefined) return "mvn -q test";
  if ((await read(join(repoPath, "pyproject.toml"))) !== undefined) {
    return "pytest -q";
  }
  return undefined;
}

async function read(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

async function readJson(path: string): Promise<unknown> {
  const text = await read(path);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
