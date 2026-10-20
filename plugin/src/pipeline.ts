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
import { DeskZ, ListenersZ, hearersText, listenersText, overhearText, publicView, readListeners, type Desk, type Hearing, type Listener } from '../../src/engine/desk.ts';
import { findPlayerTurn, notesNear } from '../../src/engine/turn.ts';
import { extractJson } from '../../src/llm/json.ts';
import type { PromptLibrary } from '../../src/prompts/library.ts';
import { commentKey, type PlayerComment } from './comments.ts';
import { TickZ, applyTick, emptyStory, liveThreads, shouldWrite, storyNote, threadsText, type StoryMemory } from './story.ts';
import { TurnTrace, type Answer } from './trace.ts';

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
  /** Keep the whole request as RisuAI gave it in the trace (long, but shows what the model was sent). */
  traceRequest: boolean;
  /** The desk decides each turn who hears the player's thoughts right now (asleep, away, a spell): docs/research/ignorance.md. */
  hearingNow: boolean;
  /** Story threads (docs/research/storylines.md): off, written when the player asks, or also on their own when the story stalls. */
  story: 'off' | 'manual' | 'auto';
  /** Who writes the threads: RisuAI's main model or its auxiliary one. */
  storyModel: 'main' | 'aux';
}

/** The owner's sizes (src/engine/baseline.ts OWNER_SIZES). */
export const DEFAULT_SETTINGS: Settings = {
  heard: true,
  canon: true,
  size: true,
  sizes: { short: 'two to four sentences, under 80 words: answer and stop', medium: 'about 150-200 words', long: 'up to 400 words, taking the room this moment needs' },
  traceRequest: true,
  hearingNow: true,
  story: 'off',
  storyModel: 'main',
};

export interface TurnContext {
  /** Character and chat (RisuAI ids), so canon and listeners stay with their chat. */
  chatKey: string;
  /** A readable name for the log: "Aniel · chat 3". */
  chatName?: string;
  /** The player's messages in the chat so far (the turn number in the log). */
  turnNo?: number;
  /** The player's notes in the chat ({{comment::…}}, {{// …}}); new ones go to the trace. */
  comments?: PlayerComment[];
  /** The player's last message as stored in the chat (helps find it among a preset's blocks). */
  playerText?: string;
  /** The last message of the chat is the character's: the player pressed "continue", there is no new turn. */
  continuing?: boolean;
}

export interface Deps {
  /** One call to the auxiliary model; returns its text (and the model, when known). */
  ask(prompt: string, kind: 'desk' | 'listeners' | 'canon' | 'story'): Promise<Answer>;
  store: Store;
  prompts: PromptLibrary;
  now?: () => number;
  /** Where the turn's calls and decisions are recorded (docs/plugin.md, "Трасса"). */
  trace?: TurnTrace;
  /** Writes story threads in the background (the main model may take a while; no reply waits for it). */
  writeStory?(chatKey: string, material: StoryMaterial, turnNo: number): void;
}

/** What threads are written from: the setting, the story as the GM sees it (unspoken parts cut), threads, the player's points. */
export interface StoryMaterial {
  setup: string;
  story: string;
  threads: string;
  points: string;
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
  /** Story threads: the pace and what was done ("pace slack ×2 · 2 live · writing"). */
  story?: string;
  notesAt: 'turn' | 'end' | 'none';
  calls: number;
  ms: number;
  errors: string[];
}

export type Size = 'short' | 'medium' | 'long';

/** What the plugin keeps per chat (pluginStorage `ro.chat.<character>/<chat>`); the panel edits it. */
export interface ChatMemory {
  canon: CanonRow[];
  /** The player's own points: ((canon: …)). */
  points: string[];
  /** Things the player dropped: ((canon-drop: …)). */
  dropped: string[];
  /** Keys of player messages whose things were decided (a regenerated answer decides nothing new). */
  decided: string[];
  listeners: Listener[];
  /** Sizes the player chose in the panel, by player message (the key of its text): they replace the desk's. */
  sizes: Record<string, Size>;
  /** Who perceived the player's thoughts before and after the latest turn (by its key): a swipe of it reads the same "before". */
  hearing?: { key: string; before: Hearing[]; now: Hearing[] };
  /** Notes of the player already put in a trace (commentKey), so each is traced once. */
  comments?: string[];
  /** The latest turn, for the panel: which message, what the desk said, what was decided on it. */
  last?: { key: string; excerpt: string; size?: Size; why?: string; canon: string[]; at: string };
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
  const tr = deps.trace ?? new TurnTrace(now);
  const label = ctx.playerText ? ctx.playerText.replace(/\s+/g, ' ').trim() : '';
  tr.note('turn', { turn: ctx.turnNo ? `#${ctx.turnNo}` : '', chat: ctx.chatName ?? ctx.chatKey, chatKey: ctx.chatKey, mode: 'plugin', ...(label ? { input: label } : {}) });
  if (s.traceRequest) tr.note('request.in', { messages: messages.map((m) => ({ role: m.role, content: m.content })) });
  const finish = (out: Msg[], skipped?: string, why?: string) => {
    const r = { ...report, ...(skipped ? { skipped } : {}), ms: now() - t0 };
    if (skipped) tr.note('turn.skipped', { reason: why ?? skipped });
    else tr.note('request.out', { messages: out.length, turn: r.turn, changes: changesOf(messages, out) });
    tr.note('turn.end', { turn: ctx.turnNo ? `#${ctx.turnNo}` : '', calls: r.calls, latencyMs: r.ms, ...(r.errors.length ? { error: r.errors.join('; ') } : {}) });
    return { messages: out, report: r };
  };
  const ask = async (prompt: string, role: string, about: string) => {
    report.calls++;
    const kind = role === 'canon' ? 'canon' : role === 'desk:listeners' ? 'listeners' : role === 'story:tick' ? 'story' : 'desk';
    return tr.call(role, about, prompt, () => deps.ask(prompt, kind));
  };
  const fail = (step: string, e: unknown) => report.errors.push(`${step}: ${(e instanceof Error ? e.message : String(e)).slice(0, 160)}`);

  if (ctx.continuing) return finish(messages, 'continue', 'a "continue": the last message of the chat is the character’s');
  const turn = findPlayerTurn(messages, ctx.playerText);
  report.turn = turn.at;
  if (turn.at < 0) return finish(messages, 'no player message found');
  // A trailing assistant message after the player's turn is a preset's prefill: notes go before it.
  const prefill = turn.tail > turn.at ? turn.tail : -1;

  const out = messages.map((m) => ({ ...m }));
  const memKey = `ro.chat.${ctx.chatKey}`;
  const mem: ChatMemory = { canon: [], points: [], dropped: [], decided: [], listeners: [], sizes: {}, ...((await deps.store.get(memKey)) as Partial<ChatMemory> | undefined) };
  // The player's notes written since the last turn: into this turn's trace, next to what they are about.
  const seen = new Set(mem.comments ?? []);
  for (const c of ctx.comments ?? []) if (!seen.has(commentKey(c))) tr.note('player.comment', { ...c });
  if (ctx.comments) mem.comments = ctx.comments.map(commentKey).slice(-500);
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
  const turnKey = fnv(input);
  const before = cleanAnswer(textOf([...out.slice(0, turn.at)].reverse().find((m) => m.role === 'assistant')));

  // Who hears the player's thoughts, read once per paragraph of the setup (a telepath must not go deaf when M1 cuts).
  let listeners = '';
  let overheard = '';
  if (s.heard) {
    try {
      const setup = [...out.filter((m) => m.role === 'system').map(textOf), before && turn.start >= 0 ? `Opening:\n${cleanAnswer(textOf(out[turn.start]))}` : '', mem.points.length ? `Settled by the player for this story:\n${mem.points.map((x) => `- ${x}`).join('\n')}` : ''].filter(Boolean).join('\n\n');
      const stored = (await deps.store.get(PARAGRAPHS_KEY)) as Record<string, Listener[]> | undefined;
      const cache = new Map(Object.entries(stored ?? {}));
      let chunk = 0;
      const r = await readListeners(
        setup,
        async (card) => {
          const about = `who hears the player's thoughts — setup part ${++chunk}, ${card.length} chars not read before: «${card.slice(0, 60).replace(/\s+/g, ' ')}…»`;
          const x = await json(await ask(deps.prompts.render('gm.listeners', { player: PLAYER, card }).text, 'desk:listeners', about), ListenersZ);
          // An unusable answer counts as "nobody here" for these paragraphs, as before; the trace keeps the answer.
          if (!x) fail('listeners', `part ${chunk}: no usable answer`);
          return x?.listeners ?? [];
        },
        cache,
        { rethrow: (e) => (fail('listeners', e), false) },
      );
      if (r.read) await deps.store.set(PARAGRAPHS_KEY, bounded(Object.fromEntries(cache), PARAGRAPHS_CAP));
      const known = new Map(mem.listeners.map((x) => [x.name.toLowerCase(), x]));
      for (const x of r.listeners) if (!known.has(x.name.toLowerCase()) || x.hears === 'all') known.set(x.name.toLowerCase(), x);
      mem.listeners = [...known.values()];
      listeners = listenersText({ listeners: mem.listeners });
      overheard = overhearText({ listeners: mem.listeners });
      report.listeners = [listeners, overheard && `hears every thought: ${overheard}`].filter(Boolean).join('; ');
      if (!s.hearingNow && (mem.listeners.length || r.read)) tr.note('canon.listeners', { text: mem.listeners.map((x) => `${x.name} — ${x.hears === 'all' ? 'every thought' : 'thoughts addressed to them'}${x.how ? ` (${x.how})` : ''}`).join('; ') });
    } catch (e) {
      fail('listeners', e);
    }
  }

  // Who hears right now (s.hearingNow): the desk of this turn reads every listener with last turn's state. A swipe of the
  // same message reads the same "before", so its desk comes from the cache.
  const hearing = s.heard && s.hearingNow;
  const hearBefore: Hearing[] = !hearing ? [] : mem.hearing?.key === turnKey ? mem.hearing.before : (mem.hearing?.now ?? []);
  const hearers = hearing ? hearersText(mem.listeners, hearBefore) : '';
  const mainKey = (text: string) => fnv(JSON.stringify(['turn', text]));
  const deskFor = async (text: string, last: string, things: boolean, role: string, about: string, now = false): Promise<Desk | undefined> => {
    const key = fnv(JSON.stringify(now && hearing ? [text, hearers, 'now'] : [text, listeners]));
    const hit = deskCache[key];
    if (hit && (hit.things || !things)) return hit.desk;
    const asNow = now && hearing;
    const p = deps.prompts.render('gm.desk', { player: PLAYER, last: last || '(the story begins)', input: text || '(no words or actions this turn)', events: '', listeners: asNow ? '' : listeners, canon: things, hearers: asNow ? hearers : '', hearing_now: asNow, ...s.sizes }).text;
    const d = await json(await ask(p, role, about), DeskZ);
    if (d) {
      deskCache[key] = { desk: d, things };
      // The desk of a message's own turn is the one to reuse when it is an earlier turn later.
      if (now) deskCache[mainKey(text)] = { desk: d, things };
      deskChanged = true;
    }
    return d;
  };

  let desk: Desk | undefined;
  if (s.heard || s.canon || s.size) {
    try {
      const cached = !!deskCache[fnv(JSON.stringify(hearing ? [input, hearers, 'now'] : [input, listeners]))];
      desk = await deskFor(input, before, s.canon, 'desk', 'this turn: size, what nobody could perceive' + (s.canon ? ', things named aloud' : '') + (hearing ? ', who hears thoughts now' : ''), true);
      if (!desk) report.errors.push('desk: no usable answer');
      else if (cached) tr.note('desk.cached', { why: 'the same turn was read before (a swipe or a regenerated answer): no call' });
    } catch (e) {
      fail('desk', e);
    }
  }
  if (desk) {
    report.size = desk.size;
    report.why = desk.why ?? undefined;
  }

  // Who hears now: the desk's answer, listeners it did not mention keep last turn's state (or hear, when there is none).
  if (hearing && desk) {
    const k = (n: string) => n.trim().toLowerCase();
    const said = new Map((desk.hearing ?? []).map((h) => [k(h.name), h]));
    const was = new Map(hearBefore.map((h) => [k(h.name), h]));
    const now: Hearing[] = mem.listeners.map((l) => {
      const h = said.get(k(l.name)) ?? was.get(k(l.name));
      return { name: l.name, now: h ? h.now : true, why: h?.why ?? null, hears: l.hears ?? 'addressed' };
    });
    for (const h of desk.hearing ?? []) if (!mem.listeners.some((l) => k(l.name) === k(h.name))) now.push({ ...h, hears: h.hears ?? 'all' });
    mem.hearing = { key: turnKey, before: hearBefore, now: now.filter((h) => h.now || mem.listeners.some((l) => k(l.name) === k(h.name))) };
    if (now.length) tr.note('canon.listeners', { text: now.map((h) => `${h.name} — ${h.now ? 'hears' : 'does not hear'} now${h.why ? ` (${h.why})` : ''}; ${h.hears === 'all' ? 'every thought' : 'thoughts addressed to them'}`).join('; ') });
    report.listeners = now.map((h) => `${h.name}: ${h.now ? 'hears' : 'not now'}${h.why ? ` (${h.why})` : ''}`).join('; ');
  }
  /** Who gets the cut thoughts as overheard on a turn: by that turn's desk when it said who hears, else every telepath. */
  const overheardFor = (d: Desk) => {
    if (!hearing || !d.hearing) return overheard;
    const all = new Map(mem.listeners.map((l) => [l.name.trim().toLowerCase(), l]));
    return d.hearing
      .filter((h) => h.now && (h.hears ?? all.get(h.name.trim().toLowerCase())?.hears ?? 'all') === 'all')
      .map((h) => {
        const how = all.get(h.name.trim().toLowerCase())?.how;
        return `${h.name}${how ? ` (${how})` : h.why ? ` (${h.why})` : ''}`;
      })
      .join('; ');
  };

  // M1: what the GM reads of the player's messages — this turn through the desk, earlier ones from the cache or the desk.
  if (s.heard) {
    const view = (text: string, d: Desk) => {
      const who = overheardFor(d);
      return publicView(text, d, { player: PLAYER, mode: 'remove', ...(who ? { overheard: who } : {}) });
    };
    if (desk) {
      const v = view(input, desk);
      out[turn.at]!.content = v.text;
      report.cut = v.cut;
      report.unseen = v.unseen;
      report.unmatched = v.unmatched;
    }
    if (desk) tr.note('desk', { size: desk.size, why: desk.why, spoke: desk.spoke, cut: report.cut, unseen: report.unseen, unmatched: report.unmatched, things: desk.things ?? [] });
    const missing: { i: number; text: string; last: string }[] = [];
    let last = '';
    for (let i = storyFrom; i < turn.at; i++) {
      const m = out[i]!;
      if (m.role === 'assistant') last = cleanAnswer(textOf(m));
      if (m.role !== 'user') continue;
      const hit = deskCache[mainKey(textOf(m))] ?? deskCache[fnv(JSON.stringify([textOf(m), listeners]))];
      if (hit) out[i]!.content = view(textOf(m), hit.desk).text;
      else missing.push({ i, text: textOf(m), last });
    }
    await Promise.all(
      missing.slice(-BACKFILL).map(async (x) => {
        try {
          const d = await deskFor(x.text, x.last, false, 'desk:backfill', `an earlier turn (request message #${x.i}) the plugin has not read yet: «${x.text.slice(0, 60).replace(/\s+/g, ' ')}…»`);
          if (d) {
            out[x.i]!.content = view(x.text, d).text;
            report.backfilled++;
          }
        } catch (e) {
          fail('backfill', e);
        }
      }),
    );
    if (missing.length) tr.note('desk.backfill', { checked: missing.length, read: report.backfilled, leftAsIs: Math.max(0, missing.length - BACKFILL), limit: BACKFILL });
  }

  // Story threads: the pace and the threads' fate this turn, read from the turn as the GM sees it (after the cut), beside canon.
  const storyKey = `ro.story.${ctx.chatKey}`;
  const storyOn = s.story !== 'off';
  const storyWas: StoryMemory = storyOn ? { ...emptyStory(), ...((await deps.store.get(storyKey)) as Partial<StoryMemory> | undefined) } : emptyStory();
  const tickRun =
    storyOn && storyWas.ticked !== turnKey
      ? (async () => {
          const live = liveThreads(storyWas);
          const p = deps.prompts.render('story.tick', { last: before || '(the story begins)', input: textOf(out[turn.at]) || '(no words or actions this turn)', threads: threadsText(live) }).text;
          const t = await json(await ask(p, 'story:tick', `the pace of the scene${live.length ? ` and what happened to ${live.length} thread(s)` : ''}`), TickZ);
          if (!t) fail('story', 'tick: no usable answer');
          return t;
        })().catch((e) => {
          fail('story', e);
          return undefined;
        })
      : Promise.resolve(undefined);

  // M2: things named aloud this turn, decided once per chat.
  const notes: string[] = [];
  if (s.canon) {
    const ledger = new CanonLedger();
    ledger.rows = mem.canon;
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
          const r = await json(await ask(p, 'canon', `first-contact canon for: ${things.map((t) => t.term).join(', ')}`), DecisionZ);
          for (const x of r?.things ?? []) {
            const t = things.find((y) => y.term.toLowerCase() === x.term.toLowerCase()) ?? things.find((y) => x.term.toLowerCase().includes(y.term.toLowerCase()));
            if (!t || ledger.find(t.term)) continue;
            const row: CanonRow = { term: t.term, status: x.status === 'open' ? (x.default ?? 'absent') : x.status, fact: x.fact, reading: x.reading ?? undefined, keepOut: x.keep_out ?? [], heard: t.said ? spokenWith(input, t.term).slice(-3) : [], shown: t.shown ?? undefined, source: 'auto', confidence: x.confidence ?? (x.status === 'open' ? 'low' : 'high'), at: turnKey };
            ledger.set(row);
            report.canon.push(`${row.term} → ${row.status}${row.confidence === 'low' ? ' (unsure)' : ''} — ${row.fact}`);
            tr.note('canon.decision', { term: row.term, status: row.status, confidence: row.confidence, fact: row.fact, reading: row.reading });
          }
        }
        mem.decided = [...mem.decided, turnKey].slice(-500);
      } catch (e) {
        fail('canon', e);
      }
      mem.canon = ledger.rows;
    }
    const inPlay = ledger.inPlay([input, before]);
    const earlier = inPlay.filter((r) => r.at !== turnKey);
    if (earlier.length) tr.note('canon.known', { terms: earlier.map((r) => r.term) });
    const note = [canonNote(inPlay, PLAYER), mem.points.length ? `[Settled by the player for this story — keep to it]\n${mem.points.slice(-12).map((x) => `- ${x}`).join('\n')}` : ''].filter(Boolean).join('\n\n');
    if (note) notes.push(note);
  }
  if (storyOn) {
    const tick = await tickRun;
    // Read again: a background write may have landed while this turn was processed.
    const latest: StoryMemory = { ...emptyStory(), ...((await deps.store.get(storyKey)) as Partial<StoryMemory> | undefined) };
    let st = tick ? applyTick(latest, tick, turnKey) : latest;
    const note = storyNote(st);
    if (note) notes.push(note);
    const write = shouldWrite(st, s.story, ctx.turnNo ?? 0, now());
    if (write && deps.writeStory) {
      const lines: string[] = [];
      for (let i = storyFrom; i <= turn.at; i++) {
        const m = out[i]!;
        if (m.role === 'user') lines.push(`Player: ${textOf(m)}`);
        else if (m.role === 'assistant') lines.push(`GM: ${cleanAnswer(textOf(m))}`);
      }
      const story = lines.join('\n\n');
      deps.writeStory(ctx.chatKey, { setup: out.filter((m) => m.role === 'system').map(textOf).join('\n\n').slice(0, 12000), story: story.slice(Math.max(0, story.length - 16000)), threads: threadsText(st.threads.filter((t) => t.status !== 'resolved')), points: mem.points.map((x) => `- ${x}`).join('\n') }, ctx.turnNo ?? 0);
      st = { ...st, writing: now() };
    }
    const live = liveThreads(st);
    report.story = [st.pace ? `pace ${st.pace}${st.pace === 'slack' && st.slack > 1 ? ` ×${st.slack}` : ''}` : '', `${live.length} live`, write && deps.writeStory ? 'writing threads' : ''].filter(Boolean).join(' · ');
    tr.note('story', { pace: st.pace, slack: st.slack, live: live.map((t) => t.title), writing: !!(write && deps.writeStory), ...(note ? { note } : {}) });
    try {
      await deps.store.set(storyKey, st);
    } catch (e) {
      fail('storage', e);
    }
  }

  // The player's size for this message (set in the panel) wins over the desk's.
  const mine = mem.sizes[turnKey];
  const size = mine ?? desk?.size;
  if (mine) {
    report.size = mine;
    report.why = `yours${desk ? ` (the desk said ${desk.size})` : ''}`;
    tr.note('size', { size: mine, why: report.why });
  }
  if (s.size && size) notes.push(`[Length of this reply: ${size} — ${s.sizes[size]}.]`);
  mem.last = { key: turnKey, excerpt: input.slice(0, 160), ...(desk ? { size: desk.size, why: desk.why ?? undefined } : {}), canon: mem.canon.filter((r) => r.at === turnKey).map((r) => r.term), at: report.at };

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
    mem.sizes = bounded(mem.sizes, 300);
    await deps.store.set(memKey, mem);
    if (deskChanged) await deps.store.set(DESK_KEY, bounded(deskCache, DESK_CAP));
  } catch (e) {
    fail('storage', e);
  }
  return finish(out);
}

/** What the plugin changed: messages whose text differs, and the message it added (the notes at the end). */
export function changesOf(before: Msg[], after: Msg[]): { i: number; role: string; before?: string; after?: string; added?: boolean }[] {
  const out: { i: number; role: string; before?: string; after?: string; added?: boolean }[] = [];
  let j = 0;
  for (let i = 0; i < after.length; i++) {
    const a = after[i]!;
    const b = before[j];
    if (after.length > before.length && b && (a.role !== b.role || textOf(a) !== textOf(b)) && textOf(after[i + 1]) === textOf(b) && after[i + 1]?.role === b.role) {
      out.push({ i, role: a.role, after: textOf(a), added: true });
      continue;
    }
    if (!b) {
      out.push({ i, role: a.role, after: textOf(a), added: true });
      continue;
    }
    if (textOf(a) !== textOf(b)) out.push({ i, role: a.role, before: textOf(b), after: textOf(a) });
    j++;
  }
  return out;
}
