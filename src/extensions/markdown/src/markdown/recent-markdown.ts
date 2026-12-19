/** 每个查看器和 schema 独立保留解析结果。Each viewer and schema owns its parsed results. */
export class RecentMarkdown<T> {
  private readonly entries = new Map<
    string,
    { source: string; version: string; value: T; size: number }
  >();

  public read(
    uri: string,
    source: string,
    version: string,
    parse: () => T,
    estimate: (value: T) => number,
  ) {
    const entry = this.entries.get(uri);
    this.entries.delete(uri);
    if (entry?.version === version && entry.source === source) {
      this.entries.set(uri, entry);
      return entry.value;
    }
    const value = parse();
    const size = source.length * 2 + estimate(value);
    const budget = 16 * 1024 * 1024;
    if (size <= budget) {
      for (const [key, previous] of this.entries) {
        if (this.entries.size > 1 || size + previous.size > budget) this.entries.delete(key);
      }
      this.entries.set(uri, { source, version, value, size });
    }
    return value;
  }
}
