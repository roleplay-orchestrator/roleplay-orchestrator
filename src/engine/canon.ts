/**
 * First-contact canon (docs/research/ignorance.md, M2; the owner's idea 2 "questions in the moment"). When the player
 * names aloud or shows something the people of the story may not know (a train in a medieval town, a smartphone to a
 * noble from another world), one call decides once, for this branch of the chat and from this turn on, what it is to
 * them; the decision is kept in a ledger, and the GM gets a short note after the input whenever the thing is in play.
 * The decision sees only the setting and the words actually heard, so it cannot pass on what nobody here could know.
 * The owner decides how it shows (12 Oct): the GM decides by itself and, when unsure, a short OOC footnote says what
 * was settled and how to change it; the player overrides with ((canon: …)) in a turn and forgets a thing with
 * ((canon-drop: …)).
 */
import { z } from 'zod';

import { speechRanges, type Thing } from './desk.ts';
export type { Thing };

export const DecisionZ = z.object({
  things: z.array(
    z.object({
      term: z.string(),
      status: z.enum(['absent', 'exists', 'rare', 'open']),
      default: z.enum(['absent', 'exists', 'rare']).nullish(),
      fact: z.string(),
      reading: z.string().nullish(),
      keep_out: z.array(z.string()).nullish(),
      confidence: z.enum(['high', 'low']).nullish(),
    }),
  ),
});

export interface CanonRow {
  term: string;
  status: 'absent' | 'exists' | 'rare';
  fact: string;
  reading?: string;
  /** Words for the real thing's parts nobody here could get from the words heard; never shown to the GM (for checks). */
  keepOut: string[];
  /** Sentences said aloud that contain the term, most recent last (at most 3): what people here have to go on. */
  heard: string[];
  shown?: string;
  source: 'auto' | 'user';
  confidence: 'high' | 'low';
  at: string;
}

const norm = (s: string) => s.toLowerCase().normalize('NFKC').trim();

/** Sentences of a text that contain the term (case-insensitive), for the "heard" record. */
export function sentencesWith(text: string, term: string): string[] {
  const t = norm(term);
  return text
    .split(/(?<=[.!?…。])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s && norm(s).includes(t));
}

/**
 * What was said aloud that contains the term: the quoted speech that holds it, or, in a turn with no double-style
 * quotes at all (British single quotes, chat-style speech), the sentence that holds it.
 */
export function spokenWith(text: string, term: string): string[] {
  const t = norm(term);
  const speech = speechRanges(text).map(([a, b]) => text.slice(a, b));
  if (speech.length) return speech.filter((s) => norm(s).includes(t));
  return sentencesWith(text, term);
}

/**
 * The player's canon commands in a turn: ((canon: …)) points, ((canon-drop: …)) things to forget, and the turn without
 * them (what the story sees).
 */
export function parseOverrides(text: string): { text: string; overrides: string[]; drops: string[] } {
  const overrides: string[] = [];
  const drops: string[] = [];
  const rest = text.replace(/\(\(\s*canon(\s*-\s*drop)?\s*:\s*([\s\S]*?)\)\)/gi, (_, drop: string | undefined, x: string) => {
    (drop ? drops : overrides).push(x.trim());
    return '';
  });
  return { text: overrides.length || drops.length ? rest.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim() : text, overrides, drops };
}

/**
 * Whether a text names a term as a word ("trains" names "train"; "people" does not name "pe"). A Latin-script word may
 * end in a plural or possessive; words of other scripts may take any ending (поезда, 기차를); scripts without spaces
 * between words (Chinese, Japanese, Thai) are matched anywhere.
 */
export function mentions(text: string, term: string): boolean {
  const t = norm(term);
  if (!t) return false;
  const x = norm(text);
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u.test(t)) return x.includes(t);
  const esc = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const end = /\p{Script=Latin}$/u.test(t) ? "(?:s|es|'s)?(?![\\p{L}\\p{N}])" : '';
  return new RegExp(`(?<![\\p{L}\\p{N}])${esc}${end}`, 'u').test(x);
}

export class CanonLedger {
  rows: CanonRow[] = [];

  find(term: string): CanonRow | undefined {
    const t = norm(term);
    return this.rows.find((r) => norm(r.term) === t);
  }

  /** Things not settled yet (by term), each once. */
  fresh(things: Thing[]): Thing[] {
    const seen = new Set<string>();
    return things.filter((x) => {
      const k = norm(x.term);
      if (!k || seen.has(k) || this.find(x.term)) return false;
      seen.add(k);
      return true;
    });
  }

  drop(term: string): void {
    this.rows = this.rows.filter((r) => norm(r.term) !== norm(term));
  }

  set(row: CanonRow): void {
    this.rows = [...this.rows.filter((r) => norm(r.term) !== norm(row.term)), row];
  }

  /** Adds what was said aloud this turn to the rows whose term it contains. */
  hear(publicText: string): void {
    for (const r of this.rows) {
      const s = spokenWith(publicText, r.term);
      if (s.length) r.heard = [...new Set([...r.heard, ...s])].slice(-3);
    }
  }

  /** Rows about things in play: named in this turn or in the last passage (at most 4); things that exist need no note. */
  inPlay(texts: string[]): CanonRow[] {
    const all = texts.join('\n');
    return this.rows.filter((r) => r.status !== 'exists' && mentions(all, r.term)).slice(-4);
  }

  /** What the settled rows look like to the decider for the next things. */
  settledText(): string {
    return this.rows.map((r) => `- ${r.term}: ${r.status} — ${r.fact}`).join('\n');
  }
}

/** The note after the player's input (not stored in the history), for the rows in play. */
export function canonNote(rows: CanonRow[], player: string): string {
  if (!rows.length) return '';
  const lines = rows.map((r) => {
    const q = (h: string) => (/["“”«»'‘’「」]/.test(h) ? h : `"${h}"`);
    const heard = r.heard.length ? `${player} has said aloud only: ${r.heard.map(q).join(' … ')}` : r.shown ? `${player} only showed it: ${r.shown}` : `${player} has not explained it`;
    const reading = r.reading ? ` To someone here it most likely means: ${r.reading}.` : '';
    return `- "${r.term}": ${r.fact} ${/[.!?…"”»'’」』]$/.test(heard) ? heard : `${heard}.`}${reading}`;
  });
  return [
    '[What people here have to go on — for you, not for the reader]',
    ...lines,
    'People here know only these words and sights. When they meet these things they react in their own terms — ask about what is in front of them, misname it, guess wrong — or let it pass.',
  ].join('\n');
}

/** The OOC footnote for decisions the decider was unsure of (the owner's choice: decide, and say so when unsure). */
export function canonFootnote(rows: CanonRow[]): string {
  const unsure = rows.filter((r) => r.confidence === 'low');
  if (!unsure.length) return '';
  return `((Canon settled for this story: ${unsure.map((r) => `${r.term} — ${r.fact.replace(/[.!?…]+$/, '')}`).join('; ')}. To change it, write ((canon: …)); to forget it, ((canon-drop: …)).))`;
}

/** A reply without the canon footnote (it is for the player only; the GM never reads it back). */
export function stripFootnote(text: string): string {
  return text.replace(/\n*\(\(Canon settled for this story: [\s\S]*\)\)\s*$/, '');
}
