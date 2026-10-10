/**
 * Tracing (ADR-0006, FR-O1, FR-O7).
 * A trace is a tree of spans. Every model call, rule check and state change of a turn
 * is a span. Secrets are masked on write.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { maskDeep, maskSecrets } from '../util/secrets.ts';

export type SpanKind = 'turn' | 'step' | 'llm' | 'rule' | 'state' | 'perception' | 'probe' | 'judge' | 'other';

export interface Span {
  id: string;
  parentId?: string;
  traceId: string;
  kind: SpanKind;
  name: string;
  startedAt: number;
  endedAt?: number;
  attrs: Record<string, unknown>;
  events: { at: number; name: string; data?: unknown }[];
  error?: string;
}

export { maskSecrets };

export class Tracer {
  readonly traceId: string;
  readonly spans: Span[] = [];
  /** Current span per async context, so parallel NPC calls get correct parents. */
  private readonly current = new AsyncLocalStorage<string>();

  constructor(
    private readonly sinkPath?: string,
    traceId?: string,
  ) {
    this.traceId = traceId ?? randomUUID();
    if (sinkPath) mkdirSync(dirname(sinkPath), { recursive: true });
  }

  start(kind: SpanKind, name: string, attrs: Record<string, unknown> = {}, parentId?: string): Span {
    const span: Span = {
      id: randomUUID(),
      parentId: parentId ?? this.current.getStore(),
      traceId: this.traceId,
      kind,
      name,
      startedAt: Date.now(),
      attrs,
      events: [],
    };
    this.spans.push(span);
    return span;
  }

  end(span: Span, attrs: Record<string, unknown> = {}, error?: unknown): Span {
    span.endedAt = Date.now();
    Object.assign(span.attrs, attrs);
    if (error) span.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    if (this.sinkPath) appendFileSync(this.sinkPath, JSON.stringify(maskDeep(span)) + '\n');
    return span;
  }

  /** Runs fn inside a span; nested spans started inside become children. */
  async run<T>(kind: SpanKind, name: string, attrs: Record<string, unknown>, fn: (span: Span) => Promise<T>): Promise<T> {
    const span = this.start(kind, name, attrs);
    return this.current.run(span.id, async () => {
      try {
        const result = await fn(span);
        this.end(span);
        return result;
      } catch (e) {
        this.end(span, {}, e);
        throw e;
      }
    });
  }

  /** Id of the span active in the current async context. */
  currentSpanId(): string | undefined {
    return this.current.getStore();
  }

  event(span: Span, name: string, data?: unknown): void {
    span.events.push({ at: Date.now(), name, data });
  }
}

/** A tracer that drops everything (for tests and probes). */
export const NULL_TRACER = new Tracer();
