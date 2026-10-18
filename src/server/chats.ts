/**
 * Chats of the compatibility server (docs/compat.md#канон-чата). Frontends send no chat id and trim the history (RisuAI
 * keeps the greeting and slides a window over the rest; SillyTavern drops the oldest messages), and they rewrite our
 * answers before sending them back (card scripts strip image tags and HUD lines). So a chat is recognized by the
 * messages the client keeps sending: the stored chat that has seen the most of them, among those that share the
 * request's first message (the pinned greeting, or a message seen there before). A chat of a few answers on the same
 * greeting, played just now, also counts when the player rewrote the first lines and started over.
 *
 * What a chat keeps, one JSON file per chat, survives restarts and messages dropping out of the window: canon
 * decisions, the player's own points, the things the player dropped, and who in the story hears thoughts.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mentions, parseOverrides, spokenWith, type CanonRow } from '../engine/canon.ts';
import type { Listener } from '../engine/desk.ts';

/** A point the player settled about the story: ((canon: …)) in a message, or added from the admin API. */
export interface PlayerPoint {
  text: string;
  at: string;
  from: 'chat' | 'admin';
}

export interface ChatState {
  id: string;
  /** The opening's first words, for lists. */
  label: string;
  created: string;
  updated: string;
  answers: number;
  /** Key of the first message when it is the assistant's opening (the greeting a frontend keeps). */
  opening?: string;
  /** Keys of the messages seen in this chat (oldest first, capped). */
  seen: string[];
  canon: CanonRow[];
  points: PlayerPoint[];
  /** Things the player dropped: no decision and no note for them again. */
  dropped: string[];
  /** Keys of the player messages whose things were decided (a regenerated answer decides nothing new). */
  decided: string[];
  listeners: Listener[];
  /** The loaded card this chat is played with (src/server/cards.ts). */
  card?: string;
  cardName?: string;
  /** The player chose to play this chat without a card (server screen). */
  cardOff?: boolean;
}

type Msg = { role: 'user' | 'assistant'; text: string };

const SEEN_CAP = 4000;
/** A chat this young on the same greeting, without a message in common, is taken for a rewritten start. */
const RESTART_ANSWERS = 3;
const RESTART_MS = 2 * 3600_000;
const norm = (s: string) => s.toLowerCase().normalize('NFKC').replace(/\s+/g, ' ').trim();

export const messageKey = (m: Msg) => createHash('sha1').update(`${m.role}\n${norm(m.text)}`).digest('hex').slice(0, 16);

export class ChatStore {
  private readonly chats = new Map<string, ChatState>();
  private readonly seenSets = new Map<string, Set<string>>();
  private loaded = false;

  /** `dir` undefined: kept in memory only. */
  constructor(private readonly dir?: string) {}

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.dir || !existsSync(this.dir)) return;
    for (const f of readdirSync(this.dir).filter((x) => x.endsWith('.json'))) {
      try {
        const c = withDefaults(JSON.parse(readFileSync(join(this.dir, f), 'utf8')) as Partial<ChatState>);
        if (c.id) this.chats.set(c.id, c);
      } catch {
        // A broken file is left as it is; the chat starts afresh.
      }
    }
  }

  private seenOf(c: ChatState): Set<string> {
    let s = this.seenSets.get(c.id);
    if (!s) this.seenSets.set(c.id, (s = new Set(c.seen)));
    return s;
  }

  list(): ChatState[] {
    this.load();
    return [...this.chats.values()].sort((a, b) => b.updated.localeCompare(a.updated));
  }

  get(id: string): ChatState | undefined {
    this.load();
    return this.chats.get(id);
  }

  /**
   * The chat a request belongs to, and the keys of its messages not seen there before (a new chat when none fits).
   * A request with nothing but an opening is not stored.
   */
  match(chat: Msg[], label: string): { chat: ChatState; keys: string[]; fresh: Set<string> } {
    this.load();
    const keys = chat.map(messageKey);
    const opening = chat[0]?.role === 'assistant' ? keys[0] : undefined;
    let best: ChatState | undefined;
    let score = 0;
    for (const c of this.chats.values()) {
      const seen = this.seenOf(c);
      // The first message a frontend sends is the pinned greeting or the oldest message still in its window.
      if (opening && c.opening !== opening && !seen.has(opening)) continue;
      const n = keys.reduce((k, x, i) => k + (i === 0 && opening ? 0 : seen.has(x) ? 1 : 0), 0);
      if (n > score || (n === score && n > 0 && best && c.updated > best.updated)) [best, score] = [c, n];
    }
    // Nothing in common, but the same greeting as a chat of a few answers just played: its first messages were
    // rewritten (players often edit their first line and start over), so it is still that chat.
    if (!best && opening) {
      const recent = new Date(Date.now() - RESTART_MS).toISOString();
      best = this.list().find((c) => c.opening === opening && c.answers <= RESTART_ANSWERS && c.updated >= recent);
    }
    const now = new Date().toISOString();
    const c = best ?? withDefaults({ id: newId(), label, created: now, updated: now, opening });
    const seen = this.seenOf(c);
    const fresh = new Set(keys.filter((k) => !seen.has(k)));
    if (!best && keys.length > (opening ? 1 : 0)) this.chats.set(c.id, c);
    for (const k of fresh) {
      seen.add(k);
      c.seen.push(k);
    }
    if (c.seen.length > SEEN_CAP) {
      for (const k of c.seen.splice(0, c.seen.length - SEEN_CAP)) seen.delete(k);
    }
    return { chat: c, keys, fresh };
  }

  save(c: ChatState): void {
    c.updated = new Date().toISOString();
    if (!this.dir || !this.chats.has(c.id)) return;
    mkdirSync(this.dir, { recursive: true });
    const f = join(this.dir, `${c.id}.json`);
    writeFileSync(`${f}.tmp`, JSON.stringify(c, null, 1));
    renameSync(`${f}.tmp`, f);
  }

  remove(id: string): boolean {
    this.load();
    const had = this.chats.delete(id);
    this.seenSets.delete(id);
    if (this.dir && existsSync(join(this.dir, `${id}.json`))) rmSync(join(this.dir, `${id}.json`));
    return had;
  }
}

function newId(): string {
  return `${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${randomBytes(3).toString('hex')}`;
}

function withDefaults(c: Partial<ChatState>): ChatState {
  return { id: '', label: '', created: '', updated: '', answers: 0, seen: [], canon: [], points: [], dropped: [], decided: [], listeners: [], ...c };
}

/** The player's point: kept once; decisions about things it names give way to it (the player's word wins). */
export function addPoint(c: ChatState, text: string, from: PlayerPoint['from']): boolean {
  const t = text.trim();
  if (!t || c.points.some((p) => norm(p.text) === norm(t))) return false;
  c.points.push({ text: t, at: new Date().toISOString(), from });
  c.canon = c.canon.filter((r) => !mentions(t, r.term));
  return true;
}

/** Forgets a thing: its decision, the points that name it, and no decision for it again. */
export function dropThing(c: ChatState, term: string): boolean {
  const t = term.trim();
  if (!t) return false;
  const before = c.canon.length + c.points.length;
  c.canon = c.canon.filter((r) => norm(r.term) !== norm(t) && !mentions(r.term, t));
  c.points = c.points.filter((p) => !mentions(p.text, t));
  const fresh = !c.dropped.some((d) => norm(d) === norm(t));
  if (fresh) c.dropped.push(t);
  return fresh || c.canon.length + c.points.length !== before;
}

/** Brings a dropped thing back: the next mention decides it again. */
export function undropThing(c: ChatState, term: string): boolean {
  const n = c.dropped.length;
  c.dropped = c.dropped.filter((d) => norm(d) !== norm(term));
  return c.dropped.length !== n;
}

/** A thing the player has dropped or settled with a point: not for the decider. */
export function playerSettled(c: ChatState, term: string): boolean {
  return c.dropped.some((d) => norm(d) === norm(term) || mentions(term, d)) || c.points.some((p) => mentions(p.text, term));
}

/**
 * Takes in the player's messages not seen in this chat before: ((canon-drop: …)) and ((canon: …)) commands, and what
 * was said aloud for the "heard" record of decided things. True when something changed.
 */
export function absorb(c: ChatState, chat: Msg[], keys: string[], fresh: Set<string>): boolean {
  let changed = false;
  chat.forEach((m, i) => {
    if (m.role !== 'user' || !fresh.has(keys[i]!)) return;
    const p = parseOverrides(m.text);
    for (const d of p.drops) changed = dropThing(c, d) || changed;
    for (const x of p.overrides) changed = addPoint(c, x, 'chat') || changed;
    for (const r of c.canon) {
      const s = spokenWith(p.text, r.term);
      if (s.length) {
        r.heard = [...new Set([...r.heard, ...s])].slice(-3);
        changed = true;
      }
    }
  });
  return changed;
}
