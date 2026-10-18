/**
 * The compat server's terminal screen (npm run serve -- --tui; docs/compat.md#экран-сервера): what each client request
 * did, the canon of each chat, the loaded cards and the live log, with keys to change canon and cards while playing in
 * the client. Plain ANSI on the alternate screen, no dependencies.
 *
 * Keys: 1–4 or Tab — screens; ↑↓ — select; ←→ — chats / their canon; a — add a point; e — edit; x — drop or remove;
 * u — bring a dropped thing back; c — play the selected chat with the selected card; n — no card for it;
 * m — card matching on or off; r — reload the card folder; l — load a card file; q — quit.
 */
import type { CompatServer } from './compat.ts';
import type { Span, TraceEvent, Tracer } from '../trace/trace.ts';
import { addPoint, dropThing, undropThing, type ChatState } from './chats.ts';
import type { BudgetWatch } from '../llm/budget.ts';
import { money } from '../llm/budget.ts';

export interface TurnView {
  id: string;
  started: number;
  label?: string;
  chat?: string;
  card?: string;
  model?: string;
  input?: string;
  status: 'running' | 'ok' | 'error' | 'aborted';
  costUsd?: number;
  latencyMs?: number;
  calls: string[];
  steps: string[];
  params?: Record<string, unknown>;
  error?: string;
}

type Tab = 'turns' | 'canon' | 'cards' | 'log';
const TABS: Tab[] = ['turns', 'canon', 'cards', 'log'];
const TITLES: Record<Tab, string> = { turns: 'Requests', canon: 'Canon', cards: 'Cards', log: 'Log' };

const ESC = '\x1b[';
const paint = (code: string, s: string) => `${ESC}${code}m${s}${ESC}0m`;
const dim = (s: string) => paint('2', s);
const bold = (s: string) => paint('1', s);

/** Display width of a character: CJK and Hangul take two cells. */
function cells(ch: string): number {
  const c = ch.codePointAt(0)!;
  return (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1faff) ? 2 : 1;
}

/** A line cut to `w` cells, ANSI codes kept and not counted. */
export function fit(s: string, w: number): string {
  let out = '';
  let n = 0;
  for (let i = 0; i < s.length; ) {
    if (s[i] === '\x1b') {
      const m = /^\x1b\[[0-9;?]*[A-Za-z]/.exec(s.slice(i));
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    const ch = String.fromCodePoint(s.codePointAt(i)!);
    const c = cells(ch);
    if (n + c > w) return `${out}${ESC}0m`;
    out += ch;
    n += c;
    i += ch.length;
  }
  return out;
}

const one = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
const ago = (t: number) => {
  const s = Math.round((Date.now() - t) / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`;
};

/** Turns as the screen shows them, built from the server's trace events. */
export class TurnFeed {
  readonly turns: TurnView[] = [];
  private readonly turnOf = new Map<string, string>();

  listen = (e: TraceEvent): void => {
    const s = e.span;
    if (e.type === 'start' && s.kind === 'turn') {
      this.turnOf.set(s.id, s.id);
      this.turns.unshift({ id: s.id, started: s.startedAt, status: 'running', calls: [], steps: [], model: String(s.attrs.model ?? '') });
      if (this.turns.length > 200) this.turns.pop();
      return;
    }
    const turnId = s.parentId ? this.turnOf.get(s.parentId) : undefined;
    if (e.type === 'start') {
      if (turnId) this.turnOf.set(s.id, turnId);
      return;
    }
    const t = turnId ? this.turns.find((x) => x.id === turnId) : undefined;
    if (!t) return;
    const a = s.attrs as Record<string, unknown>;
    if (e.type === 'end' && s.kind === 'llm') {
      const ms = s.endedAt ? s.endedAt - s.startedAt : 0;
      t.calls.push(`${a.role ?? s.name} · ${a.answeredBy ?? a.model ?? ''} · ${(ms / 1000).toFixed(1)}s${a.costUsd ? ` · ${money(Number(a.costUsd))}` : ''}${s.error ? ` · ${paint('31', one(String(s.error)).slice(0, 80))}` : ''}`);
      if (a.role === 'compat' && a.params) t.params = a.params as Record<string, unknown>;
      return;
    }
    if (e.type !== 'note') return;
    switch (s.name) {
      case 'turn':
        Object.assign(t, { label: a.turn, chat: a.chat, card: a.card, model: a.model, input: a.input });
        break;
      case 'turn.end':
        t.status = a.error ? 'error' : t.status === 'aborted' ? 'aborted' : 'ok';
        t.costUsd = Number(a.costUsd ?? 0);
        t.latencyMs = Number(a.latencyMs ?? 0);
        if (a.error) t.error = String(a.error);
        break;
      case 'turn.aborted':
        t.status = 'aborted';
        break;
      case 'desk':
        t.steps.push(`desk: ${a.size}${a.why ? ` — ${one(String(a.why))}` : ''}${(a.cut as string[] | undefined)?.length ? ` · cut ${(a.cut as string[]).map((x) => `«${one(x)}»`).join(' ')}` : ''}`);
        break;
      case 'canon.decision':
        t.steps.push(`canon: ${a.term} → ${a.status} (${a.confidence}) — ${one(String(a.fact ?? ''))}`);
        break;
      case 'canon.player':
        t.steps.push(`canon point: ${one(String(a.text ?? ''))}`);
        break;
      case 'card':
        t.steps.push(`card: ${a.name} (by ${a.by}, ${a.score})`);
        break;
      case 'card.assets':
        t.steps.push(`images: ${[...((a.fixed as string[]) ?? []), ...((a.unknown as string[]) ?? []).map((x) => `${x} (unknown)`)].join(', ')}`);
        break;
      case 'format.check': {
        const added = (a.added as string[] | undefined) ?? [];
        const missing = ((a.checks as { name: string; ok?: boolean }[] | undefined) ?? []).filter((c) => c.ok === false).map((c) => c.name);
        if (missing.length || added.length) t.steps.push(`format: ${missing.length ? `missing ${missing.join(', ')}` : 'complete'}${added.length ? ` · added ${added.length}` : ''}`);
        break;
      }
    }
  };
}

export interface TuiOptions {
  server: CompatServer;
  tracer: Tracer;
  url: string;
  budget?: BudgetWatch;
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
  onQuit: () => void;
}

interface CanonItem {
  kind: 'row' | 'point' | 'dropped';
  text: string;
  key: string;
}

export class CompatTui {
  readonly feed = new TurnFeed();
  private readonly log: string[] = [];
  private tab: Tab = 'turns';
  private sel: Record<Tab, number> = { turns: 0, canon: 0, cards: 0, log: 0 };
  private chatSel = 0;
  private focus: 'chats' | 'canon' = 'chats';
  private prompt?: { label: string; value: string; done: (v: string) => void };
  private message = '';
  private timer?: NodeJS.Timeout;
  private readonly input: NodeJS.ReadStream;
  private readonly output: NodeJS.WriteStream;

  constructor(private readonly o: TuiOptions) {
    this.input = o.input ?? process.stdin;
    this.output = o.output ?? process.stdout;
    o.tracer.on(this.feed.listen);
    o.tracer.on(() => this.draw());
  }

  /** Lines of the live log (PrettyLog writes here instead of the terminal). */
  write = (t: string): void => {
    for (const line of t.split('\n')) if (line) this.log.push(line);
    if (this.log.length > 1000) this.log.splice(0, this.log.length - 1000);
    this.draw();
  };

  start(): void {
    this.output.write(`${ESC}?1049h${ESC}?25l`);
    if (this.input.isTTY) this.input.setRawMode(true);
    this.input.setEncoding('utf8');
    this.input.on('data', this.key);
    this.output.on('resize', () => this.draw());
    this.timer = setInterval(() => this.draw(), 1000);
    this.draw();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.input.off('data', this.key);
    if (this.input.isTTY) this.input.setRawMode(false);
    this.output.write(`${ESC}?25h${ESC}?1049l`);
  }

  private chats(): ChatState[] {
    return this.o.server.chats.list();
  }

  private chat(): ChatState | undefined {
    const all = this.chats();
    return all[Math.min(this.chatSel, all.length - 1)];
  }

  private canonItems(c: ChatState | undefined): CanonItem[] {
    if (!c) return [];
    const rows = [...c.canon].sort((a, b) => Number(a.status === 'exists') - Number(b.status === 'exists'));
    return [
      ...rows.map((r): CanonItem => ({ kind: 'row', key: r.term, text: `${r.status === 'exists' ? dim(r.term) : bold(r.term)} → ${r.status}${r.confidence === 'low' ? ' (unsure)' : ''} — ${one(r.fact)}` })),
      ...c.points.map((p, i): CanonItem => ({ kind: 'point', key: String(i), text: `${paint('33', 'yours')}: ${one(p.text)}` })),
      ...c.dropped.map((d): CanonItem => ({ kind: 'dropped', key: d, text: `${dim('dropped')}: ${d}` })),
    ];
  }

  private draw(): void {
    if (this.timer === undefined) return;
    const w = this.output.columns || 100;
    const h = this.output.rows || 30;
    const left = this.o.budget?.left();
    const head = `${bold('Roleplay Orchestrator')} · ${this.o.url}${left ? ` · ${money(left.usd)} left` : ''} · cards ${this.o.server.cards.list().length}${this.o.server.cardMatch ? '' : ' (matching off)'}`;
    const tabs = TABS.map((t, i) => (t === this.tab ? paint('7', ` ${i + 1} ${TITLES[t]} `) : ` ${i + 1} ${TITLES[t]} `)).join('');
    const body = this.body(w, h - 4);
    const foot = this.prompt ? `${this.prompt.label}: ${this.prompt.value}█` : this.message || dim(this.help());
    const lines = [head, tabs, ...body.slice(0, h - 4)];
    while (lines.length < h - 1) lines.push('');
    lines.push(foot);
    this.output.write(`${ESC}H${lines.map((l) => `${fit(l, w)}${ESC}K`).join('\n')}${ESC}J`);
  }

  private help(): string {
    const common = '1-4 screens · ↑↓ select · q quit';
    if (this.tab === 'canon') return `${common} · ←→ chats/canon · a add point · e edit · x drop · u undrop`;
    if (this.tab === 'cards') return `${common} · c use for chat · n no card · m matching on/off · r reload · l load file`;
    return common;
  }

  private body(w: number, h: number): string[] {
    if (this.tab === 'log') return this.log.slice(-h);
    if (this.tab === 'turns') return this.turnsBody(h);
    if (this.tab === 'canon') return this.canonBody(w, h);
    return this.cardsBody(h);
  }

  private list<T>(items: T[], sel: number, h: number, line: (x: T) => string, active = true): string[] {
    const top = Math.max(0, Math.min(sel - Math.floor(h / 2), items.length - h));
    return items.slice(top, top + h).map((x, i) => (top + i === sel && active ? paint('7', line(x)) : line(x)));
  }

  private turnsBody(h: number): string[] {
    const turns = this.feed.turns;
    if (!turns.length) return [dim('No requests yet. Point your client at the address above.')];
    const sel = Math.min(this.sel.turns, turns.length - 1);
    const mark = { running: paint('33', '…'), ok: paint('32', '✓'), error: paint('31', '✗'), aborted: dim('■') };
    const listH = Math.min(turns.length, Math.max(3, Math.floor(h / 3)));
    const out = this.list(turns, sel, listH, (t) => `${mark[t.status]} ${ago(t.started).padStart(4)} ${t.label ?? ''} ${t.card ? `${t.card} · ` : ''}${t.model ?? ''} ${t.costUsd ? money(t.costUsd) : ''} ${t.latencyMs ? `${(t.latencyMs / 1000).toFixed(1)}s` : ''} ${dim(one(t.input).slice(0, 80))}`);
    const t = turns[sel]!;
    out.push('', bold(`${t.label ?? ''} ${one(t.chat)}`));
    if (t.input) out.push(`input: ${one(t.input)}`);
    if (t.params) out.push(`sent to the model: ${Object.entries(t.params).filter(([k]) => k !== 'extra').map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ')}${t.params.extra && Object.keys(t.params.extra as object).length ? ` extra=${JSON.stringify(t.params.extra)}` : ''}`);
    for (const s of t.steps) out.push(`  ${s}`);
    for (const c of t.calls) out.push(dim(`  call: ${c}`));
    if (t.error) out.push(paint('31', `error: ${t.error}`));
    return out;
  }

  private canonBody(w: number, h: number): string[] {
    const chats = this.chats();
    if (!chats.length) return [dim('No chats yet: canon appears here once the client plays a chat.')];
    this.chatSel = Math.min(this.chatSel, chats.length - 1);
    const lw = Math.min(40, Math.floor(w / 3));
    const left = this.list(chats, this.chatSel, h, (c) => fit(`${c.cardName ? `${c.cardName} · ` : ''}${c.label || c.id} · ${c.answers} · ${ago(Date.parse(c.updated))}`, lw - 1), this.focus === 'chats');
    const c = chats[this.chatSel]!;
    const items = this.canonItems(c);
    const sel = Math.min(this.sel.canon, Math.max(0, items.length - 1));
    const right = [bold(`${c.cardName ?? 'no card'} · chat ${c.id}`), ...(items.length ? this.list(items, sel, h - 1, (x) => x.text, this.focus === 'canon') : [dim('Nothing settled yet. a — add a point of your own.')])];
    const rows: string[] = [];
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      const l = left[i] ?? '';
      const pad = lw - [...l.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')].reduce((n, ch) => n + cells(ch), 0);
      rows.push(`${fit(l, lw)}${' '.repeat(Math.max(0, pad))}│ ${right[i] ?? ''}`);
    }
    return rows;
  }

  private cardsBody(h: number): string[] {
    const cards = this.o.server.cards.list();
    const chats = this.chats();
    const out = [dim(`Folder: ${this.o.server.cards.dir ?? '(none)'} · matching ${this.o.server.cardMatch ? 'on' : 'off'} · selected chat: ${this.chat() ? `${this.chat()!.label || this.chat()!.id}${this.chat()!.cardName ? ` (${this.chat()!.cardName})` : ''}` : 'none'}`)];
    if (!cards.length) return [...out, dim('No cards loaded. Put PNG, CHARX or JSON cards in the folder and press r, or l to load a file.')];
    const sel = Math.min(this.sel.cards, cards.length - 1);
    out.push(...this.list(cards, sel, Math.min(cards.length, h - 6), (c) => `${bold(c.name)} · ${c.card.lorebook?.entries.length ?? 0} lore · ${c.assets.length} images · ${chats.filter((x) => x.card === c.id).length} chats ${dim(c.file)}`));
    return out;
  }

  private ask(label: string, value: string, done: (v: string) => void): void {
    this.prompt = { label, value, done };
    this.draw();
  }

  private say(m: string): void {
    this.message = m;
    this.draw();
    setTimeout(() => {
      if (this.message === m) {
        this.message = '';
        this.draw();
      }
    }, 4000);
  }

  private key = (k: string): void => {
    if (this.prompt) return this.promptKey(k);
    const move = (d: number) => {
      if (this.tab === 'canon' && this.focus === 'chats') this.chatSel = Math.max(0, this.chatSel + d);
      else this.sel[this.tab] = Math.max(0, this.sel[this.tab] + d);
    };
    if (k === 'q' || k === '\x03') return this.o.onQuit();
    if (k >= '1' && k <= '4') this.tab = TABS[Number(k) - 1]!;
    else if (k === '\t') this.tab = TABS[(TABS.indexOf(this.tab) + 1) % TABS.length]!;
    else if (k === `${ESC}A`) move(-1);
    else if (k === `${ESC}B`) move(1);
    else if (k === `${ESC}C` && this.tab === 'canon') this.focus = 'canon';
    else if (k === `${ESC}D` && this.tab === 'canon') this.focus = 'chats';
    else if (this.tab === 'canon') this.canonKey(k);
    else if (this.tab === 'cards') this.cardsKey(k);
    this.draw();
  };

  private save(c: ChatState, m: string): void {
    this.o.server.chats.save(c);
    this.say(m);
  }

  private canonKey(k: string): void {
    const c = this.chat();
    if (!c) return;
    const item = this.canonItems(c)[this.sel.canon];
    if (k === 'a') return this.ask('New point (the GM keeps to it)', '', (v) => addPoint(c, v, 'admin') && this.save(c, 'Point added.'));
    if (!item || this.focus !== 'canon') return;
    if (k === 'x') {
      if (item.kind === 'row') dropThing(c, item.key);
      else if (item.kind === 'point') c.points.splice(Number(item.key), 1);
      else undropThing(c, item.key);
      this.save(c, item.kind === 'row' ? `Dropped ${item.key}: not decided again.` : 'Removed.');
    } else if (k === 'u' && item.kind === 'dropped') {
      undropThing(c, item.key);
      this.save(c, `${item.key} will be decided again when named.`);
    } else if (k === 'e' && item.kind === 'row') {
      const r = c.canon.find((x) => x.term === item.key)!;
      this.ask(`Edit "${r.term}" (becomes your point)`, `${r.term}: ${r.fact}`, (v) => {
        c.canon = c.canon.filter((x) => x !== r);
        addPoint(c, v, 'admin');
        this.save(c, 'Saved as your point.');
      });
    } else if (k === 'e' && item.kind === 'point') {
      const i = Number(item.key);
      this.ask('Edit point', c.points[i]!.text, (v) => {
        c.points.splice(i, 1);
        addPoint(c, v, 'admin');
        this.save(c, 'Point saved.');
      });
    }
  }

  private cardsKey(k: string): void {
    const shelf = this.o.server.cards;
    const card = shelf.list()[this.sel.cards];
    const c = this.chat();
    if (k === 'r') {
      const r = shelf.load();
      this.say(`Loaded ${r.loaded.length} cards${r.errors.length ? `; not loaded: ${r.errors.join('; ')}` : ''}.`);
    } else if (k === 'l')
      this.ask('Card file to load', '', (v) => {
        try {
          this.say(`Loaded ${shelf.add(v.trim()).name}.`);
        } catch (e) {
          this.say(`Not loaded: ${(e as Error).message.slice(0, 120)}`);
        }
      });
    else if (k === 'm') {
      this.o.server.cardMatch = !this.o.server.cardMatch;
      this.say(`Card matching ${this.o.server.cardMatch ? 'on' : 'off'}.`);
    } else if (k === 'c' && card && c) {
      Object.assign(c, { card: card.id, cardName: card.name, cardOff: false });
      this.save(c, `Chat ${c.label || c.id} is played with ${card.name}.`);
    } else if (k === 'n' && c) {
      Object.assign(c, { card: undefined, cardName: undefined, cardOff: true });
      this.save(c, `Chat ${c.label || c.id} is played without a card.`);
    }
  }

  private promptKey(k: string): void {
    const p = this.prompt!;
    if (k === '\r' || k === '\n') {
      this.prompt = undefined;
      if (p.value.trim()) p.done(p.value);
    } else if (k === '\x1b' || k === '\x03') this.prompt = undefined;
    else if (k === '\x7f' || k === '\b') p.value = [...p.value].slice(0, -1).join('');
    else if (!k.startsWith('\x1b')) p.value += k.replace(/[\x00-\x1f]/g, '');
    this.draw();
  }
}
