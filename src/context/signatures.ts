/**
 * Repo Intelligence：从源码里抽方法/构造器签名与测试脚手架行。
 *
 * 只做静态、语言无关的粗提取；目的不是编译器级准确，而是让 planner/coder
 * 知道“这个方法到底收什么参数”，不要靠猜。
 */
import { readFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";

const MAX_SIGNATURE_CHARS = 240;
const MAX_SIGNATURES = 16;
const MAX_TEST_PATTERNS = 4;
const MAX_TEST_PATTERN_CHARS = 180;

const SOURCE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts",
  ".java", ".kt", ".kts", ".py", ".go", ".rs", ".cs", ".rb", ".php",
  ".c", ".h", ".cc", ".cpp", ".hpp",
]);

const CONTROL_CALL = /\b(?:if|for|while|switch|catch|return|new|throw|assert|synchronized)\s*\(/u;
const CONTROL_START = /^(?:if|for|while|switch|catch|return|throw|new|assert|else|do|try)\b/u;

const TEST_PATTERN =
  /@BeforeEach|@BeforeAll|@AfterEach|@AfterAll|\bsetUp\b|\btearDown\b|@Autowired|\bregisterUser\b|\bActor\b|\bDELETE\s+FROM\b|\blogin\s*\(/iu;

export interface SignatureMatch {
  path: string;
  signature: string;
}

/** 从一份源码文本抽取签名；按扩展名选择规则。 */
export function extractSignatures(path: string, text: string, max = MAX_SIGNATURES): string[] {
  const extension = extname(path).toLowerCase();
  if (!SOURCE_EXTENSIONS.has(extension)) return [];
  const cleaned = stripComments(text, extension);
  const raw =
    extension === ".java" || extension === ".kt" || extension === ".kts"
      ? javaSignatures(cleaned)
      : extension === ".py"
        ? pythonSignatures(cleaned)
        : extension === ".go"
          ? goSignatures(cleaned)
          : tsSignatures(cleaned);

  const signatures: string[] = [];
  for (const candidate of raw) {
    const signature = normalizeSignature(candidate);
    if (signature === "" || CONTROL_START.test(signature) || CONTROL_CALL.test(signature)) {
      continue;
    }
    if (signatures.includes(signature)) continue;
    signatures.push(signature.slice(0, MAX_SIGNATURE_CHARS));
    if (signatures.length >= max) break;
  }
  return signatures;
}

/** 测试文件里的登录/Actor/清理关键行，供 planner 判断脚手架。 */
export function extractTestPatterns(text: string, max = MAX_TEST_PATTERNS): string[] {
  const patterns: string[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line === "" || !TEST_PATTERN.test(line)) continue;
    const normalized = line.replace(/\s+/gu, " ").slice(0, MAX_TEST_PATTERN_CHARS);
    if (patterns.includes(normalized)) continue;
    patterns.push(normalized);
    if (patterns.length >= max) break;
  }
  return patterns;
}

/** 按符号名查签名；files 建议传相关性排序后的列表。 */
export async function findSymbols(
  repoPath: string,
  files: readonly string[],
  query: string,
  max = 20,
): Promise<SignatureMatch[]> {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [];
  const matches: SignatureMatch[] = [];
  for (const path of files) {
    if (!SOURCE_EXTENSIONS.has(extname(path).toLowerCase())) continue;
    let text: string;
    try {
      text = await readFile(join(repoPath, path), "utf8");
    } catch {
      continue;
    }
    const stem = basename(path).replace(/\.[^.]+$/u, "").toLowerCase();
    const wholeClass = stem === needle || stem.includes(needle);
    for (const signature of extractSignatures(path, text)) {
      if (!wholeClass && !signature.toLowerCase().includes(needle)) continue;
      matches.push({ path, signature });
      if (matches.length >= max) return matches;
    }
  }
  return matches;
}

function javaSignatures(text: string): string[] {
  const out: string[] = [];
  const methods =
    /(?:^|\n)\s*((?:(?:public|protected|private|static|final|abstract|synchronized|native|default|strictfp)\s+)+)([\w$<>\[\],.?]+\s+)?(\w+)\s*\(([\s\S]*?)\)\s*(?:throws\s+[\w.,\s<>]+)?\s*[{;]/gu;
  for (const match of text.matchAll(methods)) {
    out.push(match[0]);
  }
  // 接口方法通常没有 public；补一条只有返回类型 + 名字 + 分号的规则。
  const interfaces =
    /(?:^|\n)\s*([\w$<>\[\],.?]+\s+)(\w+)\s*\(([\s\S]*?)\)\s*(?:throws\s+[\w.,\s<>]+)?\s*;/gu;
  for (const match of text.matchAll(interfaces)) {
    out.push(match[0]);
  }
  return out;
}

function tsSignatures(text: string): string[] {
  const out: string[] = [];
  const patterns = [
    /(?:^|\n)\s*((?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+\w+\s*\([\s\S]*?\)\s*(?::\s*[^{]+)?)\s*\{/gu,
    /(?:^|\n)\s*((?:export\s+)?(?:const|let|var)\s+\w+\s*=\s*(?:async\s*)?\([\s\S]*?\)\s*(?::\s*[^=]+)?)\s*=>/gu,
    /(?:^|\n)\s*((?:(?:public|private|protected|static|readonly|async|get|set)\s+)*\w+\s*\([\s\S]*?\)\s*(?::\s*[^{]+)?)\s*\{/gu,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      out.push(match[0]);
    }
  }
  return out;
}

function pythonSignatures(text: string): string[] {
  const out: string[] = [];
  const pattern =
    /(?:^|\n)\s*((?:async\s+)?def\s+\w+\s*\([\s\S]*?\)\s*(?:->\s*[^:\n]+)?)\s*:/gu;
  for (const match of text.matchAll(pattern)) {
    out.push(match[0]);
  }
  return out;
}

function goSignatures(text: string): string[] {
  const out: string[] = [];
  const pattern =
    /(?:^|\n)\s*(func\s+(?:\([^)]*\)\s*)?\w+\s*\([\s\S]*?\)\s*(?:\([^)]*\)|[\w*\[\].]+)?)\s*\{/gu;
  for (const match of text.matchAll(pattern)) {
    out.push(match[0]);
  }
  return out;
}

function stripComments(text: string, extension: string): string {
  let cleaned = text.replace(/\/\*[\s\S]*?\*\//gu, "");
  if (extension === ".py") {
    cleaned = cleaned.replace(/#.*$/gmu, "");
  } else {
    cleaned = cleaned.replace(/\/\/.*$/gmu, "");
  }
  return cleaned;
}

function normalizeSignature(raw: string): string {
  return raw
    .replace(/^[\s\n]+/u, "")
    .replace(/\s*[{;]\s*$/u, "")
    .replace(/\s*=>\s*$/u, "")
    .replace(/\s*:\s*$/u, "")
    .replace(/\s+/gu, " ")
    .trim();
}
