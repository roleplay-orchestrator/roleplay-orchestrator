/**
 * Record & replay of model calls (plan §10.3: "Запись и воспроизведение ответов моделей").
 * Content-addressed by a canonical hash of the request, so a regression run
 * replays byte-identical answers without touching the API.
 */
import { createHash } from 'node:crypto';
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

  private path(key: string): string {
    return join(this.dir, key.slice(0, 2), `${key}.json`);
  }

  get(key: string): CacheEntry | undefined {
    if (this.mode === 'off' || this.mode === 'record') return undefined;
    const p = this.path(key);
    if (!existsSync(p)) return undefined;
    try {
      return JSON.parse(readFileSync(p, 'utf8')) as CacheEntry;
    } catch {
      return undefined;
    }
  }

  put(entry: CacheEntry): void {
    if (this.mode === 'off' || this.mode === 'replay') return;
    const p = this.path(entry.key);
    mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(entry, null, 1));
    renameSync(tmp, p);
  }
}
