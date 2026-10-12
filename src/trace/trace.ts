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

export type SpanKind = 'turn' | 'step' | 'llm' | 'rule' | 'state' | 'perception' | 'probe' | 'judge' | 'note' | 'other';

/**
 * What a listener sees (docs/logging.md): a span starting or ending, an event inside a span, or a note — a
 * one-shot record of what a part of the pipeline decided (the desk's cut, a canon decision, the reply size).
 */
export type TraceEvent = { type: 'start' | 'end'; span: Span } | { type: 'event'; span: Span; name: string; data?: unknown } | { type: 'note'; span: Span };
export type TraceListener = (e: TraceEvent) => void;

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
  private readonly listeners: TraceListener[] = [];

  constructor(
    private readonly sinkPath?: string,
    traceId?: string,
    /** How many finished spans to keep in memory (a long-running server keeps only recent ones; the file has all). */
    private readonly keep = Infinity,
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
    this.push(span);
    this.emit({ type: 'start', span });
    return span;
  }

  private push(span: Span): void {
    this.spans.push(span);
    if (this.spans.length > this.keep) this.spans.splice(0, this.spans.length - this.keep);
  }

  /** Subscribes to spans and notes as they happen (the live log); returns the unsubscribe function. */
  on(listener: TraceListener): () => void {
    this.listeners.push(listener);
    return () => this.listeners.splice(this.listeners.indexOf(listener), 1);
  }

  private emit(e: TraceEvent): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
        // A broken log view must never break a turn.
      }
    }
  }

  /** A note: what a part of the pipeline decided, as data (category = name), written to the trace like a span. */
  note(name: string, attrs: Record<string, unknown> = {}): Span {
    const now = Date.now();
    const span: Span = { id: randomUUID(), parentId: this.current.getStore(), traceId: this.traceId, kind: 'note', name, startedAt: now, endedAt: now, attrs, events: [] };
    this.push(span);
    if (this.sinkPath) appendFileSync(this.sinkPath, JSON.stringify(maskDeep(span)) + '\n');
    this.emit({ type: 'note', span });
    return span;
  }

  end(span: Span, attrs: Record<string, unknown> = {}, error?: unknown): Span {
    span.endedAt = Date.now();
    Object.assign(span.attrs, attrs);
    if (error) span.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    if (this.sinkPath) appendFileSync(this.sinkPath, JSON.stringify(maskDeep(span)) + '\n');
    this.emit({ type: 'end', span });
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
    this.emit({ type: 'event', span, name, data });
  }
}

/** A tracer that drops everything (for tests and probes). */
export const NULL_TRACER = new Tracer();
