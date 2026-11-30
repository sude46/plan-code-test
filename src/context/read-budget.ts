/**
 * tool loop 的“不同文件读取”预算。
 *
 * 缓存命中/重复读同一文件不占预算；只有第一次读某个路径才计数。
 * 目的：防止 coder 在仓库里漫游，把步数/时间烧在 read_file 上。
 */
export class ReadBudget {
  private readonly seen = new Set<string>();
  private readonly maxDistinct: number;

  constructor(maxDistinct: number) {
    this.maxDistinct = maxDistinct;
  }

  /** 返回 true 表示允许读取；重复路径始终允许（交给 read cache）。 */
  allow(path: string): boolean {
    if (this.seen.has(path)) return true;
    if (this.seen.size >= this.maxDistinct) return false;
    this.seen.add(path);
    return true;
  }

  get size(): number {
    return this.seen.size;
  }
}
