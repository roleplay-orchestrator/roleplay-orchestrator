/**
 * The trace of one plugin turn (docs/plugin.md): every call to the auxiliary model with its prompt, answer, time and
 * purpose, and every decision as a note. The spans have the server's format (src/trace/trace.ts), so the panel renders
 * them with the server's live log (src/trace/pretty.ts) and an exported file opens with `npm run logs`.
 */
import type { Span, SpanKind } from '../../src/trace/trace.ts';
import { maskDeep } from '../../src/util/secrets.ts';

/** What the auxiliary model answered: the text, and the model when RisuAI says which one it was. */
export type Answer = string | { text: string; model?: string };

export class TurnTrace {
  readonly traceId: string;
  private readonly list: Span[] = [];
  private n = 0;

  constructor(
    private readonly now: () => number = () => Date.now(),
    traceId?: string,
  ) {
    this.traceId = traceId ?? `${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  private span(kind: SpanKind, name: string, attrs: Record<string, unknown>, startedAt: number): Span {
    return { id: `${this.traceId}.${++this.n}`, traceId: this.traceId, kind, name, startedAt, attrs, events: [] };
  }

  /** A decision of the turn (category = the name's head, as on the server: "desk", "canon.decision", "request.out"…). */
  note(name: string, attrs: Record<string, unknown> = {}): void {
    const at = this.now();
    this.list.push({ ...this.span('note', name, attrs, at), endedAt: at });
  }

  /** One model call: role "desk", "desk:backfill", "desk:listeners", "canon"…; `about` says what it was for. */
  async call(role: string, about: string, prompt: string, run: () => Promise<Answer>): Promise<string> {
    // Filed under "calls": the panel's summary shows what was decided, the next level each call.
    const span = this.span('llm', role, { role, category: 'calls', about, messages: [{ role: 'user', content: prompt }] }, this.now());
    try {
      const a = await run();
      const text = typeof a === 'string' ? a : a.text;
      Object.assign(span.attrs, { content: text, ...(typeof a !== 'string' && a.model ? { model: a.model } : {}) });
      return text;
    } catch (e) {
      span.error = e instanceof Error ? e.message : String(e);
      throw e;
    } finally {
      span.endedAt = this.now();
      span.attrs.latencyMs = span.endedAt - span.startedAt;
      this.list.push(span);
    }
  }

  /** The spans in the order they finished, keys masked (a card may quote one). */
  spans(): Span[] {
    return maskDeep(this.list) as Span[];
  }
}
