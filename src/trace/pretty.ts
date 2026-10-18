/**
 * The live log (docs/logging.md): the trace rendered for a person, one block per turn, filtered by category.
 * The full trace (every span and note, as JSONL) stays the source of truth; this view only chooses what to show.
 *
 * Categories:
 * - turn   — a turn starts (who said what) and ends (calls, tokens, price, time);
 * - desk   — the turn desk: reply size and why, what was cut as private, things named aloud (M1, M2);
 * - canon  — first-contact canon: decisions, the player's own points, footnotes, thought listeners (M2);
 * - size   — the reply size when no desk runs;
 * - gm     — the game master's call: model, time to first words, tokens (plan vs text), price;
 * - plan   — the GM's private plan, in full;
 * - calls  — every other model call, one line each (judges, simulated player, characters, chronicler…);
 * - net    — failed attempts, retries, refusals and errors;
 * - tools  — agent tools, memory, state scribe and guard notes;
 * - prompt — the full messages sent with each call (long);
 * - reply  — the full raw answer of each call (long).
 * - format — the format keeper: the output elements the card requires, which the reply has, what was added (docs/research/format-keeper.md);
 * Presets: brief (turn, desk, canon, size, gm, format), debug (brief + plan, calls, net, tools), all, off.
 */
import type { Span, TraceEvent } from './trace.ts';

export const CATEGORIES = ['turn', 'desk', 'canon', 'size', 'gm', 'format', 'plan', 'calls', 'net', 'tools', 'prompt', 'reply'] as const;
export type Category = (typeof CATEGORIES)[number];
const PRESETS: Record<string, Category[]> = {
  off: [],
  brief: ['turn', 'desk', 'canon', 'size', 'gm', 'format'],
  debug: ['turn', 'desk', 'canon', 'size', 'gm', 'format', 'plan', 'calls', 'net', 'tools'],
  all: [...CATEGORIES],
};

/** "brief", "debug,prompt", "turn,gm,-size" → the set of categories to show (unknown names are an error). */
export function parseShow(spec: string | undefined, fallback = 'brief'): Set<Category> {
  const out = new Set<Category>();
  for (const raw of (spec?.trim() || fallback).split(',').map((x) => x.trim()).filter(Boolean)) {
    const minus = raw.startsWith('-');
    const name = minus ? raw.slice(1) : raw;
    const cats = PRESETS[name] ?? ((CATEGORIES as readonly string[]).includes(name) ? [name as Category] : undefined);
    if (!cats) throw new Error(`log: unknown category "${name}" (presets: ${Object.keys(PRESETS).join(', ')}; categories: ${CATEGORIES.join(', ')})`);
    for (const c of cats) (minus ? out.delete(c) : out.add(c));
  }
  return out;
}

/** Which category a model call belongs to, by its role. */
function callCategory(full: string): Category {
  const role = full.split(':')[0]!;
  if (role === 'desk') return 'desk';
  if (role === 'canon') return 'canon';
  if (role === 'sizer') return 'size';
  if (role === 'format') return 'format';
  if (role === 'baseline' || role === 'compat' || role === 'gm' || role === 'writer' || role === 'guard-rewrite') return 'gm';
  if (role === 'character' || role === 'chronicler' || role === 'scribe' || role === 'guard') return 'tools';
  return 'calls';
}

/** Which category a note belongs to, by its name ("desk", "canon.decision", …). */
function noteCategory(name: string): Category {
  const head = name.split('.')[0]!;
  return (CATEGORIES as readonly string[]).includes(head) ? (head as Category) : 'tools';
}

const k = (n: number) => (n >= 10_000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const usd = (x: number) => `$${x < 0.01 ? x.toFixed(4) : x.toFixed(3)}`;
const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const clip = (s: string, n: number) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

export interface PrettyOptions {
  show: Set<Category>;
  color?: boolean;
  /** Longest excerpt of the player's input and of quoted text (default 200). */
  width?: number;
  /** Dollars left to spend (src/llm/budget.ts), shown at the end of each turn. */
  budget?: () => { usd: number; scope: string } | undefined;
}

/** Renders trace events as lines of text; feed it events (live) or spans read back from a trace file. */
export class PrettyLog {
  private readonly c: (code: string, t: string) => string;

  constructor(
    private readonly write: (text: string) => void,
    private readonly o: PrettyOptions,
  ) {
    this.c = o.color ? (code, t) => `\x1b[${code}m${t}\x1b[0m` : (_code, t) => t;
  }

  /** The listener for Tracer.on(). */
  readonly listen = (e: TraceEvent): void => {
    if (e.type === 'start') this.started(e.span);
    else if (e.type === 'end') this.ended(e.span);
    else if (e.type === 'note') this.noted(e.span);
    else if (e.type === 'event' && e.name === 'attempt_failed') this.failed(e.span, e.data as Record<string, unknown>);
  };

  /** A span read back from a trace file (only finished spans and notes are there). */
  replay(span: Span): void {
    if (span.kind === 'note') this.noted(span);
    else {
      if (span.kind === 'llm') this.prompt(span);
      for (const ev of span.events) if (ev.name === 'attempt_failed') this.failed(span, ev.data as Record<string, unknown>, ev.at);
      this.ended(span);
    }
  }

  private on(cat: Category): boolean {
    return this.o.show.has(cat);
  }

  private line(at: number, cat: string, text: string, color: string): void {
    const t = new Date(at).toTimeString().slice(0, 8);
    this.write(`${this.c('2', t)} ${this.c(color, cat.padEnd(6))} ${text}\n`);
  }

  private more(text: string): void {
    for (const l of text.split('\n')) this.write(`${' '.repeat(16)}${l}\n`);
  }

  private started(span: Span): void {
    if (span.kind !== 'llm') return;
    const role = String(span.attrs.role ?? span.name);
    if (callCategory(role) === 'gm' && this.on('gm')) {
      const msgs = (span.attrs.messages as { content: string }[] | undefined) ?? [];
      const chars = msgs.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : 0), 0);
      this.line(span.startedAt, 'gm', `→ ${span.attrs.model} · ${msgs.length} messages, ~${k(Math.round(chars / 3.6))} tokens in${span.attrs.stream ? ' · streaming' : ''}`, '32');
    }
    this.prompt(span);
  }

  private prompt(span: Span): void {
    if (!this.on('prompt')) return;
    const msgs = (span.attrs.messages as { role: string; content: string }[] | undefined) ?? [];
    this.line(span.startedAt, 'prompt', `${span.attrs.role ?? span.name} → ${span.attrs.model}, ${msgs.length} messages`, '2');
    for (const m of msgs) this.more(`[${m.role}]\n${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}`);
  }

  private ended(span: Span): void {
    if (span.kind !== 'llm') return;
    const role = String(span.attrs.role ?? span.name);
    const cat = callCategory(role);
    const u = span.attrs.usage as { promptTokens: number; completionTokens: number; reasoningTokens?: number; cachedTokens?: number } | undefined;
    const cost = Number(span.attrs.costUsd ?? 0);
    const took = (span.endedAt ?? span.startedAt) - span.startedAt;
    const content = typeof span.attrs.content === 'string' ? span.attrs.content : '';
    const replayed = span.attrs.source === 'cache' ? ' · from cache' : '';
    if (span.error && this.on('net')) this.line(span.endedAt ?? span.startedAt, 'net', this.c('31', `${role} → ${span.attrs.model} failed: ${clip(span.error, 300)}`), '31');
    if (span.error) return;
    const tokens = u ? `${k(u.promptTokens)}→${k(u.completionTokens)} tok${u.reasoningTokens ? ` (reasoning ${k(u.reasoningTokens)})` : ''}${u.cachedTokens ? ` · cached ${k(u.cachedTokens)}` : ''}` : '';
    if (cat === 'gm' && this.on('gm')) {
      // How much of the answer was the private plan (estimated by its share of the text).
      const plan = /<plan>([\s\S]*?)(<\/plan>|$)/i.exec(content)?.[1] ?? '';
      const share = content.length ? plan.length / content.length : 0;
      const split = plan && u ? ` (plan ~${k(Math.round(u.completionTokens * share))}, text ~${k(Math.round(u.completionTokens * (1 - share)))})` : '';
      const ttft = span.attrs.ttftMs ? ` (first words ${secs(Number(span.attrs.ttftMs))})` : '';
      this.line(span.endedAt!, 'gm', `← ${span.attrs.answeredBy ?? span.attrs.model} ${secs(took)}${ttft} · ${tokens}${split} · ${usd(cost)}${replayed}`, '32');
    } else if (cat !== 'gm' && this.on(cat)) {
      const label = cat === 'calls' || cat === 'tools' ? `${role} ` : role.includes(':') ? `(${role.split(':').slice(1).join(':')}) ` : '';
      this.line(span.endedAt!, cat, `${label}← ${span.attrs.answeredBy ?? span.attrs.model} ${secs(took)} · ${tokens} · ${usd(cost)}${replayed}`, cat === 'calls' ? '2' : this.colorOf(cat));
    }
    if (this.on('reply') && content) {
      this.line(span.endedAt!, 'reply', `${role} ← ${span.attrs.model}`, '2');
      this.more(content);
    }
  }

  private failed(span: Span, d: Record<string, unknown>, at = Date.now()): void {
    if (!this.on('net')) return;
    this.line(at, 'net', this.c('31', `${span.attrs.role ?? span.name} → ${span.attrs.model}: attempt ${d.attempt} failed (${d.kind}${d.status ? ` ${d.status}` : ''}): ${clip(String(d.message ?? ''), 200)} — retrying`), '31');
  }

  private colorOf(cat: Category): string {
    return { turn: '1', desk: '36', canon: '33', size: '36', gm: '32', format: '36', plan: '35', calls: '2', net: '31', tools: '34', prompt: '2', reply: '2' }[cat];
  }

  private noted(span: Span): void {
    const cat = noteCategory(span.name);
    if (!this.on(cat)) return;
    const a = span.attrs;
    const w = this.o.width ?? 200;
    const at = span.startedAt;
    const col = this.colorOf(cat);
    switch (span.name) {
      case 'turn': {
        const who = [a.chat, a.mode, a.model].filter(Boolean).join(' · ');
        this.write('\n');
        this.line(at, 'turn', this.c('1', `── ${a.turn ?? ''}${who ? ` · ${who}` : ''} ──`), col);
        if (a.input) this.more(`player: ${clip(String(a.input), w)}`);
        return;
      }
      case 'turn.end': {
        const tok = `${k(Number(a.promptTokens ?? 0))}→${k(Number(a.completionTokens ?? 0))} tok`;
        const left = this.o.budget?.();
        const budget = left ? ` · left $${left.usd.toFixed(2)}${left.scope === 'key' ? ' on the key' : ''}` : '';
        this.line(at, 'turn', this.c('1', `── ${a.turn ?? ''} done · ${a.calls} calls · ${tok} · ${usd(Number(a.costUsd ?? 0))}${budget} · ${secs(Number(a.latencyMs ?? 0))}${a.error ? ` · ERROR ${a.error}` : ''} ──`), col);
        return;
      }
      case 'turn.aborted':
        this.line(at, 'turn', this.c('33', `── ${a.turn ?? ''} aborted (client disconnected) ──`), col);
        return;
      case 'desk': {
        const out = [`size ${a.size}${a.why ? ` — ${a.why}` : ''}${a.spoke === false ? ' · said nothing aloud' : ''}`];
        for (const x of (a.cut as string[] | undefined) ?? []) out.push(`cut (private): ${clip(x, w)}`);
        for (const x of (a.unseen as string[] | undefined) ?? []) out.push(`unseen: ${clip(x, w)}`);
        for (const x of (a.unmatched as string[] | undefined) ?? []) out.push(`not found in the turn: ${clip(x, w)}`);
        const things = (a.things as { term: string; said?: boolean | null; shown?: string | null }[] | undefined) ?? [];
        if (things.length) out.push(`named aloud or shown: ${things.map((t) => `${t.term}${t.shown ? ` (shown: ${t.shown})` : ''}`).join(', ')}`);
        if (!a.cut || !(a.cut as string[]).length) out.push('nothing cut');
        this.more(out.join('\n'));
        return;
      }
      case 'size':
        this.line(at, 'size', `${a.size}${a.why ? ` — ${a.why}` : ''}`, col);
        return;
      case 'canon.decision':
        this.line(at, 'canon', `${a.term} → ${a.status} (${a.confidence})${a.fact ? ` · ${clip(String(a.fact), w)}` : ''}${a.reading ? ` · heard as: ${a.reading}` : ''}`, col);
        return;
      case 'canon.known':
        this.line(at, 'canon', `in play: ${(a.terms as string[]).join(', ')} (settled earlier, noted to the GM)`, col);
        return;
      case 'canon.player':
        this.line(at, 'canon', `your point: ${a.text}`, col);
        return;
      case 'canon.footnote':
        this.line(at, 'canon', `footnote shown: ${clip(String(a.text), w)}`, col);
        return;
      case 'canon.listeners':
        this.line(at, 'canon', `hear the player's thoughts: ${a.text ? clip(String(a.text), w) : 'nobody'}`, col);
        return;
      case 'format.rules':
        this.line(at, 'format', `the card requires: ${(a.elements as { name: string; when: string }[]).map((e) => `${e.name} (${e.when === 'every_reply' ? 'every reply' : 'on a condition'})`).join(', ') || 'nothing'}`, col);
        return;
      case 'format.check': {
        const checks = a.checks as { name: string; count: number; ok?: boolean }[];
        this.line(at, 'format', checks.map((c) => `${c.name} ${c.count}${c.ok === false ? ' ✗' : ''}`).join(' · '), col);
        if ((a.added as string[] | undefined)?.length) this.more(`added: ${(a.added as string[]).join(' | ')}`);
        if ((a.dropped as string[] | undefined)?.length) this.more(`not added: ${(a.dropped as string[]).join(' | ')}`);
        return;
      }
      case 'plan':
        this.line(at, 'plan', '(private, not shown to the player)', col);
        this.more(String(a.text));
        return;
      default:
        this.line(at, cat, `${span.name}${Object.keys(a).length ? ` ${clip(JSON.stringify(a), w * 2)}` : ''}`, col);
    }
  }
}
