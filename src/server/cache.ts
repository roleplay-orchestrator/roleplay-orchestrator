/**
 * A cache that outlives the server (the owner's play: listeners, format rules and desk decisions were read again after
 * every restart). Entries are appended to a JSONL file and read back on start; a file grown past twice its cap is
 * rewritten with the newest entries. Keys are hashes of content, so an entry never goes stale.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export class FileCache<T> extends Map<string, T> {
  private loading = true;

  /** `file` undefined: a plain in-memory map. */
  constructor(
    private readonly file: string | undefined,
    private readonly cap = 20000,
  ) {
    super();
    if (file && existsSync(file)) {
      const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
      for (const line of lines) {
        try {
          const [k, v] = JSON.parse(line) as [string, T];
          super.delete(k);
          super.set(k, v);
        } catch {
          // A torn last line (the server stopped mid-write) is skipped.
        }
      }
      while (this.size > cap) super.delete(this.keys().next().value!);
      if (lines.length > 2 * cap) writeFileSync(file, [...this].map((e) => JSON.stringify(e)).join('\n') + '\n');
    }
    this.loading = false;
  }

  override set(k: string, v: T): this {
    super.set(k, v);
    if (this.loading || !this.file) return this;
    mkdirSync(dirname(this.file), { recursive: true });
    appendFileSync(this.file, JSON.stringify([k, v]) + '\n');
    if (this.size > this.cap) super.delete(this.keys().next().value!);
    return this;
  }
}
