/**
 * Record & replay of model calls (plan §10.3: "Запись и воспроизведение ответов моделей").
 * Content-addressed by a canonical hash of the request, so a regression run
 * replays byte-identical answers without touching the API.
 */
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ChatMessage, ChatResult, SamplingParams } from './types.ts';

export type CacheMode = 'off' | 'record' | 'replay' | 'auto';

export interface CacheKeyInput {
  provider: string;
  model: string;
  messages: ChatMessage[];
  params?: SamplingParams;
  /** Distinguishes repeated samples of the same request (run index, swipe index). */
  variant?: string;
  /** Distinguishes structured-output modes. */
  responseFormat?: unknown;
}

export interface CacheEntry {
  key: string;
  recordedAt: string;
  request: CacheKeyInput;
  result: Omit<ChatResult, 'source' | 'latencyMs'> & { latencyMs: number };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = canonical(v);
    }
    return out;
  }
  return value;
}

export function cacheKey(input: CacheKeyInput): string {
  const json = JSON.stringify(canonical(input));
  return createHash('sha256').update(json).digest('hex');
}

export class ResponseCache {
  constructor(
    public readonly dir: string,
    public readonly mode: CacheMode = 'auto',
  ) {}

  /** Entries are written gzipped (`.json.gz`, ~6× smaller); plain `.json` of older recordings is still read. */
  private path(key: string, gz = true): string {
    return join(this.dir, key.slice(0, 2), `${key}.json${gz ? '.gz' : ''}`);
  }

  get(key: string): CacheEntry | undefined {
    if (this.mode === 'off' || this.mode === 'record') return undefined;
    try {
      const gz = this.path(key);
      if (existsSync(gz)) return JSON.parse(gunzipSync(readFileSync(gz)).toString('utf8')) as CacheEntry;
      const plain = this.path(key, false);
      if (existsSync(plain)) return JSON.parse(readFileSync(plain, 'utf8')) as CacheEntry;
    } catch {
      return undefined;
    }
    return undefined;
  }

  put(entry: CacheEntry): void {
    if (this.mode === 'off' || this.mode === 'replay') return;
    const p = this.path(entry.key);
    mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`;
    writeFileSync(tmp, gzipSync(JSON.stringify(entry)));
    renameSync(tmp, p);
  }
}
