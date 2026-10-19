/**
 * One turn of the RisuAI plugin (docs/plugin.md): what it does to the main request before the model reads it.
 *   - the desk (one call to the auxiliary model): the reply size, what in the player's turn nobody could perceive,
 *     and the things named aloud that the world may not know;
 *   - M1: those unspoken parts are cut from what the GM reads (this turn and the earlier ones), and telepaths read from
 *     the setup get them in a block marked as theirs;
 *   - M2: first-contact canon decided once per chat and kept with it;
 *   - the notes (canon, size) after the player's message, or at the end when a preset's text follows it.
 * The same engine code as the compatibility server (src/engine/*, prompts/*). Host-free: the plugin glue (main.ts)
 * gives it the model call and the storage, the tests give fakes.
 */
import { CanonLedger, DecisionZ, canonNote, mentions, parseOverrides, spokenWith, type CanonRow } from '../../src/engine/canon.ts';
import { DeskZ, ListenersZ, listenersText, overhearText, publicView, readListeners, type Desk, type Listener } from '../../src/engine/desk.ts';
import { findPlayerTurn, notesNear } from '../../src/engine/turn.ts';
import { extractJson } from '../../src/llm/json.ts';
import type { PromptLibrary } from '../../src/prompts/library.ts';

export const PLAYER = "the user's character";

export interface Msg {
  role: string;
  content: string;
  [k: string]: unknown;
}

/** Key-value storage kept with the RisuAI save (pluginStorage). */
export interface Store {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

export interface Settings {
  /** M1: cut what nobody could perceive. */
  heard: boolean;
  /** M2: first-contact canon. */
  canon: boolean;
  /** A note with the reply size decided for this turn. */
  size: boolean;
  sizes: { short: string; medium: string; long: string };
}

/** The owner's sizes (src/engine/baseline.ts OWNER_SIZES). */
export const DEFAULT_SETTINGS: Settings = {
  heard: true,
  canon: true,
  size: true,
  sizes: { short: 'two to four sentences, under 80 words: answer and stop', medium: 'about 150-200 words', long: 'up to 400 words, taking the room this moment needs' },
};

export interface TurnContext {
  /** Character and chat (RisuAI ids), so canon and listeners stay with their chat. */
  chatKey: string;
  /** The player's last message as stored in the chat (helps find it among a preset's blocks). */
  playerText?: string;
  /** The last message of the chat is the character's: the player pressed "continue", there is no new turn. */
  continuing?: boolean;
}

export interface Deps {
  /** One call to the auxiliary model; returns its text. */
  ask(prompt: string, kind: 'desk' | 'listeners' | 'canon'): Promise<string>;
  store: Store;
  prompts: PromptLibrary;
  now?: () => number;
}

export interface TurnReport {
  at: string;
  chat: string;
  /** Index of the player's message in the request, -1 when there was none. */
  turn: number;
  skipped?: string;
  size?: string;
  why?: string;
  cut: string[];
  unseen: string[];
  unmatched: string[];
  /** Earlier messages whose unspoken parts were read now (a chat older than the plugin). */
  backfilled: number;
  listeners: string;
  canon: string[];
  notesAt: 'turn' | 'end' | 'none';
  calls: number;
  ms: number;
  errors: string[];
}

interface ChatMemory {
  canon: CanonRow[];
  /** The player's own points: ((canon: …)). */
  points: string[];
  /** Things the player dropped: ((canon-drop: …)). */
  dropped: string[];
  /** Keys of player messages whose things were decided (a regenerated answer decides nothing new). */
  decided: string[];
  listeners: Listener[];
}

interface DeskEntry {
  desk: Desk;
  things: boolean;
}

const DESK_KEY = 'ro.desk';
const PARAGRAPHS_KEY = 'ro.paragraphs';
const DESK_CAP = 400;
const PARAGRAPHS_CAP = 3000;
const BACKFILL = 4;

/** A short stable hash for cache keys (FNV-1a, 52 bits). */
export function fnv(s: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x0100019d) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + (h2 & 0xfffff).toString(16).padStart(5, '0');
}

const textOf = (m: Msg | undefined) => (typeof m?.content === 'string' ? m.content : '');
/** An earlier answer as the GM should read it: no thoughts block a frontend kept in it. */
const cleanAnswer = (t: string) => t.replace(/<Thoughts>[\s\S]*?<\/Thoughts>\s*/gi, '').trim();

function bounded<T>(o: Record<string, T>, cap: number): Record<string, T> {
  const keys = Object.keys(o);
  if (keys.length <= cap) return o;
  const out: Record<string, T> = {};
  for (const k of keys.slice(keys.length - cap)) out[k] = o[k]!;
  return out;
}

function json<T>(raw: string, schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } }): T | undefined {
  const x = extractJson(raw);
  if (!x) return undefined;
  const r = schema.safeParse(x.value);
  return r.success ? r.data : undefined;
}

/** The request as the model should receive it, and what was done. Never throws: a failed step leaves its part as it was. */
export async function processTurn(messages: Msg[], ctx: TurnContext, deps: Deps, s: Settings): Promise<{ messages: Msg[]; report: TurnReport }> {
  const now = deps.now ?? (() => Date.now());
  const t0 = now();
  const report: TurnReport = { at: new Date(t0).toISOString(), chat: ctx.chatKey, turn: -1, cut: [], unseen: [], unmatched: [], backfilled: 0, listeners: '', canon: [], notesAt: 'none', calls: 0, ms: 0, errors: [] };
  const done = (out: Msg[]) => ({ messages: out, report: { ...report, ms: now() - t0 } });
  const ask = async (prompt: string, kind: 'desk' | 'listeners' | 'canon') => {
    report.calls++;
    return deps.ask(prompt, kind);
  };
  const fail = (step: string, e: unknown) => report.errors.push(`${step}: ${(e instanceof Error ? e.message : String(e)).slice(0, 160)}`);

  if (ctx.continuing) return { messages, report: { ...report, skipped: 'continue', ms: now() - t0 } };
  const turn = findPlayerTurn(messages, ctx.playerText);
  report.turn = turn.at;
  if (turn.at < 0) return { messages, report: { ...report, skipped: 'no player message found', ms: now() - t0 } };
  // A trailing assistant message after the player's turn is a preset's prefill: notes go before it.
  const prefill = turn.tail > turn.at ? turn.tail : -1;

  const out = messages.map((m) => ({ ...m }));
  const memKey = `ro.chat.${ctx.chatKey}`;
  const mem: ChatMemory = { canon: [], points: [], dropped: [], decided: [], listeners: [], ...((await deps.store.get(memKey)) as Partial<ChatMemory> | undefined) };
  const deskCache = { ...((await deps.store.get(DESK_KEY)) as Record<string, DeskEntry> | undefined) };
  let deskChanged = false;

  // The player's ((canon: …)) points and ((canon-drop: …)) in the story's messages stay with the chat; the GM never reads them.
  const storyFrom = turn.start >= 0 ? turn.start : 0;
  for (let i = storyFrom; i <= turn.at; i++) {
    if (out[i]!.role !== 'user') continue;
    const p = parseOverrides(textOf(out[i]));
    for (const d of p.drops) {
      if (!mem.dropped.some((x) => x.toLowerCase() === d.toLowerCase())) mem.dropped.push(d);
      mem.canon = mem.canon.filter((r) => !mentions(r.term, d) && r.term.toLowerCase() !== d.toLowerCase());
      mem.points = mem.points.filter((x) => !mentions(x, d));
    }
    for (const x of p.overrides) {
      if (!mem.points.includes(x)) mem.points.push(x);
      mem.canon = mem.canon.filter((r) => !mentions(x, r.term));
    }
    out[i]!.content = p.text;
  }
  const input = textOf(out[turn.at]);
  const before = cleanAnswer(textOf([...out.slice(0, turn.at)].reverse().find((m) => m.role === 'assistant')));

  // Who hears the player's thoughts, read once per paragraph of the setup (a telepath must not go deaf when M1 cuts).
  let listeners = '';
  let overheard = '';
  if (s.heard) {
    try {
      const setup = [...out.filter((m) => m.role === 'system').map(textOf), before && turn.start >= 0 ? `Opening:\n${cleanAnswer(textOf(out[turn.start]))}` : '', mem.points.length ? `Settled by the player for this story:\n${mem.points.map((x) => `- ${x}`).join('\n')}` : ''].filter(Boolean).join('\n\n');
      const stored = (await deps.store.get(PARAGRAPHS_KEY)) as Record<string, Listener[]> | undefined;
      const cache = new Map(Object.entries(stored ?? {}));
      const r = await readListeners(setup, async (card) => (await json(await ask(deps.prompts.render('gm.listeners', { player: PLAYER, card }).text, 'listeners'), ListenersZ))?.listeners ?? [], cache);
      if (r.read) await deps.store.set(PARAGRAPHS_KEY, bounded(Object.fromEntries(cache), PARAGRAPHS_CAP));
      const known = new Map(mem.listeners.map((x) => [x.name.toLowerCase(), x]));
      for (const x of r.listeners) if (!known.has(x.name.toLowerCase()) || x.hears === 'all') known.set(x.name.toLowerCase(), x);
      mem.listeners = [...known.values()];
      listeners = listenersText({ listeners: mem.listeners });
      overheard = overhearText({ listeners: mem.listeners });
      report.listeners = [listeners, overheard && `hears every thought: ${overheard}`].filter(Boolean).join('; ');
    } catch (e) {
      fail('listeners', e);
    }
  }

  const deskFor = async (text: string, last: string, things: boolean): Promise<Desk | undefined> => {
    const key = fnv(JSON.stringify([text, listeners]));
    const hit = deskCache[key];
    if (hit && (hit.things || !things)) return hit.desk;
    const p = deps.prompts.render('gm.desk', { player: PLAYER, last: last || '(the story begins)', input: text || '(no words or actions this turn)', events: '', listeners, canon: things, ...s.sizes }).text;
    const d = await json(await ask(p, 'desk'), DeskZ);
    if (d) {
      deskCache[key] = { desk: d, things };
      deskChanged = true;
    }
    return d;
  };

  let desk: Desk | undefined;
  if (s.heard || s.canon || s.size) {
    try {
      desk = await deskFor(input, before, s.canon);
      if (!desk) report.errors.push('desk: no usable answer');
    } catch (e) {
      fail('desk', e);
    }
  }
  if (desk) {
    report.size = desk.size;
    report.why = desk.why ?? undefined;
  }

  // M1: what the GM reads of the player's messages — this turn through the desk, earlier ones from the cache or the desk.
  if (s.heard) {
    const view = (text: string, d: Desk) => publicView(text, d, { player: PLAYER, mode: 'remove', ...(overheard ? { overheard } : {}) });
    if (desk) {
      const v = view(input, desk);
      out[turn.at]!.content = v.text;
      report.cut = v.cut;
      report.unseen = v.unseen;
      report.unmatched = v.unmatched;
    }
    const missing: { i: number; text: string; last: string }[] = [];
    let last = '';
    for (let i = storyFrom; i < turn.at; i++) {
      const m = out[i]!;
      if (m.role === 'assistant') last = cleanAnswer(textOf(m));
      if (m.role !== 'user') continue;
      const hit = deskCache[fnv(JSON.stringify([textOf(m), listeners]))];
      if (hit) out[i]!.content = view(textOf(m), hit.desk).text;
      else missing.push({ i, text: textOf(m), last });
    }
    await Promise.all(
      missing.slice(-BACKFILL).map(async (x) => {
        try {
          const d = await deskFor(x.text, x.last, false);
          if (d) {
            out[x.i]!.content = view(x.text, d).text;
            report.backfilled++;
          }
        } catch (e) {
          fail('backfill', e);
        }
      }),
    );
  }

  // M2: things named aloud this turn, decided once per chat.
  const notes: string[] = [];
  if (s.canon) {
    const ledger = new CanonLedger();
    ledger.rows = mem.canon;
    const turnKey = fnv(input);
    const dropped = (t: string) => mem.dropped.some((d) => d.toLowerCase() === t.toLowerCase() || mentions(t, d)) || mem.points.some((p) => mentions(p, t));
    if (desk?.things?.length && !mem.decided.includes(turnKey)) {
      try {
        const said = (t: string) => input.toLowerCase().includes(t.toLowerCase());
        const things = ledger.fresh(desk.things.filter((t) => (t.said ? said(t.term) : !!t.shown))).filter((t) => !dropped(t.term));
        if (things.length) {
          const setting = out.filter((m) => m.role === 'system').map(textOf).join('\n\n').slice(0, 12000);
          const list = things.map((t) => {
            const words = t.said ? spokenWith(input, t.term) : [];
            return `- "${t.term}"${words.length ? ` — heard: ${words.map((w) => `"${w}"`).join(' ')}` : ''}${t.shown ? ` — seen: ${t.shown}` : ''}`;
          });
          const p = deps.prompts.render('canon.decide', { player: PLAYER, setting, settled: ledger.settledText(), user: mem.points.map((x) => `- ${x}`).join('\n'), things: list.join('\n') }).text;
          const r = await json(await ask(p, 'canon'), DecisionZ);
          for (const x of r?.things ?? []) {
            const t = things.find((y) => y.term.toLowerCase() === x.term.toLowerCase()) ?? things.find((y) => x.term.toLowerCase().includes(y.term.toLowerCase()));
            if (!t || ledger.find(t.term)) continue;
            const row: CanonRow = { term: t.term, status: x.status === 'open' ? (x.default ?? 'absent') : x.status, fact: x.fact, reading: x.reading ?? undefined, keepOut: x.keep_out ?? [], heard: t.said ? spokenWith(input, t.term).slice(-3) : [], shown: t.shown ?? undefined, source: 'auto', confidence: x.confidence ?? (x.status === 'open' ? 'low' : 'high'), at: turnKey };
            ledger.set(row);
            report.canon.push(`${row.term} → ${row.status}${row.confidence === 'low' ? ' (unsure)' : ''} — ${row.fact}`);
          }
        }
        mem.decided = [...mem.decided, turnKey].slice(-500);
      } catch (e) {
        fail('canon', e);
      }
      mem.canon = ledger.rows;
    }
    const inPlay = ledger.inPlay([input, before]);
    const note = [canonNote(inPlay, PLAYER), mem.points.length ? `[Settled by the player for this story — keep to it]\n${mem.points.slice(-12).map((x) => `- ${x}`).join('\n')}` : ''].filter(Boolean).join('\n\n');
    if (note) notes.push(note);
  }
  if (s.size && desk) notes.push(`[Length of this reply: ${desk.size} — ${s.sizes[desk.size]}.]`);

  // Notes after the player's message, where they are followed best; at the end when a preset's text follows it.
  if (notes.length) {
    if (notesNear(out, turn.at, prefill)) {
      out[turn.at]!.content = [textOf(out[turn.at]), ...notes].join('\n\n');
      report.notesAt = 'turn';
    } else {
      const note: Msg = { role: 'system', content: notes.join('\n\n') };
      if (prefill >= 0) out.splice(prefill, 0, note);
      else out.push(note);
      report.notesAt = 'end';
    }
  }

  try {
    await deps.store.set(memKey, mem);
    if (deskChanged) await deps.store.set(DESK_KEY, bounded(deskCache, DESK_CAP));
  } catch (e) {
    fail('storage', e);
  }
  return done(out);
}
