/**
 * Where the plugin keeps the traces of its last turns (docs/plugin.md, "Трасса"): one key per turn with its spans, and
 * an index with each turn's summary for the panel. RisuAI's device-local plugin storage is used when the build has it,
 * so long traces stay out of the synced save; the save's plugin storage otherwise. An export is JSONL in the server's
 * trace format: `npm run logs -- file.jsonl --show debug` reads it.
 */
import type { Span } from '../../src/trace/trace.ts';
import type { TurnReport } from './pipeline.ts';

export interface KV {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface TraceEntry extends TurnReport {
  id: string;
  chatName?: string;
  turnNo?: number;
}

const INDEX_KEY = 'ro.trace.index';
const spansKey = (id: string) => `ro.trace.${id}`;

export class TraceStore {
  constructor(
    private readonly kv: KV,
    /** How many turns to keep. */
    private readonly cap: () => number,
  ) {}

  async index(): Promise<TraceEntry[]> {
    const x = await this.kv.get(INDEX_KEY);
    return Array.isArray(x) ? (x as TraceEntry[]) : [];
  }

  async spans(id: string): Promise<Span[]> {
    const x = await this.kv.get(spansKey(id));
    return Array.isArray(x) ? (x as Span[]) : [];
  }

  /** Records a turn (newest first) and drops the turns past the cap. */
  async add(entry: TraceEntry, spans: Span[]): Promise<void> {
    await this.kv.set(spansKey(entry.id), spans);
    const all = [entry, ...(await this.index()).filter((e) => e.id !== entry.id)];
    const keep = all.slice(0, Math.max(1, this.cap()));
    await this.kv.set(INDEX_KEY, keep);
    for (const e of all.slice(keep.length)) await this.kv.remove(spansKey(e.id)).catch(() => undefined);
  }

  /** Every kept turn, oldest first, filtered; the header goes first as a note span. */
  async exportJsonl(o: { chatKey?: string; last?: number }, header: Record<string, unknown>): Promise<{ text: string; turns: number }> {
    let entries = (await this.index()).filter((e) => !o.chatKey || e.chat === o.chatKey);
    if (o.last) entries = entries.slice(0, o.last);
    const at = Date.now();
    const lines = [JSON.stringify({ id: `export-${at}`, traceId: `export-${at}`, kind: 'note', name: 'plugin.info', startedAt: at, endedAt: at, attrs: header, events: [] } satisfies Span)];
    for (const e of [...entries].reverse()) for (const s of await this.spans(e.id)) lines.push(JSON.stringify(s));
    return { text: lines.join('\n') + '\n', turns: entries.length };
  }

  async clear(): Promise<void> {
    for (const e of await this.index()) await this.kv.remove(spansKey(e.id)).catch(() => undefined);
    await this.kv.set(INDEX_KEY, []);
  }
}
