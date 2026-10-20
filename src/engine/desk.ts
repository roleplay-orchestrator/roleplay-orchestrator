/**
 * The turn desk (docs/research/ignorance.md, M1): what the game master reads of a player's turn is what the people
 * in the scene could perceive. A model labels the private parts (thoughts, feelings not shown, plans, what the player
 * decides not to say) word for word; the program cuts them. The result is the original turn with ranges deleted, so
 * no words are added or changed, plus bracketed markers. Players mark speech and thoughts differently (double or
 * single quotes, italics, parentheses, guillemets, Japanese brackets), so the only fixed rule is that words inside
 * double-style quotes are speech; everything else follows the desk's labels.
 */
import { z } from 'zod';
import { substituteMacros } from '../cards/macros.ts';
import { readByParagraph } from './paragraphs.ts';
import type { RPCard } from '../cards/types.ts';

/** With canon on (M2): a thing the player named aloud or showed that the people of the story may not know. */
export const ThingZ = z.object({ term: z.string(), said: z.boolean().nullish(), shown: z.string().nullish() });
export type Thing = z.infer<typeof ThingZ>;

export const DeskZ = z.object({
  size: z.enum(['short', 'medium', 'long']),
  why: z.string().nullish(),
  spoke: z.boolean().nullish(),
  private: z.array(z.string()).nullish(),
  unseen: z.array(z.string()).nullish(),
  /** With canon on (M2): things named aloud or shown that the people of the story may not know. */
  things: z.array(ThingZ).nullish(),
  /** With hearing_now (the plugin): who perceives the player's thoughts right now, new temporary listeners included. */
  hearing: z.array(z.object({ name: z.string(), now: z.boolean(), why: z.string().nullish(), hears: z.enum(['all', 'addressed']).nullish() })).nullish(),
});
export type Desk = z.infer<typeof DeskZ>;
export type Hearing = NonNullable<Desk['hearing']>[number];

/**
 * The listeners as the desk reads them when it decides who hears right now: every one of them with how they hear and
 * what was true last turn ("did not perceive them: asleep"); temporary listeners from last turn too.
 */
export function hearersText(listeners: Listener[], before: Hearing[]): string {
  const key = (n: string) => n.trim().toLowerCase();
  const was = new Map(before.map((h) => [key(h.name), h]));
  const all = [...listeners.map((l) => ({ name: l.name, how: l.how ?? undefined, hears: l.hears ?? 'addressed' })), ...before.filter((h) => h.now && !listeners.some((l) => key(l.name) === key(h.name))).map((h) => ({ name: h.name, how: 'for now', hears: h.hears ?? 'all' }))];
  return all
    .map((l) => {
      const h = was.get(key(l.name));
      const last = !h ? '' : h.now ? ' Last turn: perceived them.' : ` Last turn: did not perceive them${h.why ? ` (${h.why})` : ''}.`;
      return `- ${l.name}${l.how ? `: ${l.how}` : ''} (${l.hears === 'all' ? 'every thought' : 'only thoughts directed at them'}).${last}`;
    })
    .join('\n');
}

/** Who in the story perceives the player character's thoughts (prompts/gm/listeners.md), read once from the card (M1 v3). */
export const ListenersZ = z.object({ listeners: z.array(z.object({ name: z.string(), how: z.string().nullish(), hears: z.enum(['all', 'addressed']).nullish() })) });
export type Listener = z.infer<typeof ListenersZ>['listeners'][number];
/** Listeners the desk is told about: those who hear thoughts addressed to them (the desk leaves those in, like speech). */
export const listenersText = (l: { listeners: Listener[] }) =>
  l.listeners
    .filter((x) => x.hears !== 'all')
    .map((x) => `- ${x.name}${x.how ? `: ${x.how}` : ''}`)
    .join('\n');
/** Those who perceive whatever the player thinks (a telepath): the cut thoughts reach the GM in a block marked as theirs only. */
export const overhearText = (l: { listeners: Listener[] }) =>
  l.listeners
    .filter((x) => x.hears === 'all')
    .map((x) => `${x.name}${x.how ? ` (${x.how})` : ''}`)
    .join('; ');

/**
 * Who perceives the player's thoughts, read from a setup of any size by paragraph (src/engine/paragraphs.ts): a listener
 * belongs to the paragraphs that name them, so a preset shared by many cards never carries one card's telepath into
 * another, and a frontend's changing lorebook entries cost only their new paragraphs.
 */
export async function readListeners(
  setup: string,
  read: (chunk: string) => Promise<Listener[]>,
  cache = new Map<string, Listener[]>(),
  o: { chunkChars?: number; rethrow?: (e: unknown) => boolean } = {},
): Promise<{ listeners: Listener[]; read: number }> {
  const names = (x: Listener) => x.name.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3);
  const r = await readByParagraph(setup, read, { cache, owns: (x, b) => names(x).some((w) => b.toLowerCase().includes(w)), ...o });
  const byName = new Map<string, Listener>();
  for (const { item: x } of r.found) {
    const k = x.name.trim().toLowerCase();
    const had = byName.get(k);
    // A paragraph that shows the listener hears every thought outweighs one that shows less.
    if (!had || (x.hears === 'all' && had.hears !== 'all')) byName.set(k, x);
  }
  return { listeners: [...byName.values()], read: r.read };
}

/** The card in short for prompts that need the setting: description, personality, scenario, constant lore and the opening, cut to size. */
export function cardSetting(c: RPCard, player: string): string {
  const constant = (c.lorebook?.entries ?? []).filter((e) => e.constant && e.enabled).map((e) => e.content).join('\n\n');
  return substituteMacros(
    [`Name: ${c.name}`, c.description, c.personality, c.scenario, constant.slice(0, 3000), c.firstMessage && `Opening:\n${c.firstMessage}`].filter(Boolean).join('\n\n'),
    { char: c.name, user: player },
  ).slice(0, 12000);
}

/**
 * The card as the listeners prompt reads it: description, personality, scenario, every enabled lore entry (a character's
 * abilities often live in a keyword entry) and the opening; readListeners splits it into chunks.
 */
export function listenersCard(c: RPCard, player: string): string {
  const lore = (c.lorebook?.entries ?? []).filter((e) => e.enabled).map((e) => e.content);
  return substituteMacros([`Name: ${c.name}`, c.description, c.personality, c.scenario, ...lore, c.firstMessage && `Opening:\n${c.firstMessage}`].filter(Boolean).join('\n\n'), { char: c.name, user: player });
}

type Range = [number, number];

/**
 * Spans in double-style quotes: "…", “…”, «…», 「…」, 『…』 — speech in every convention we have seen, except a quote
 * wrapped whole in asterisks (*"Should I go on?"*), which some players (the owner among them) use for thoughts.
 */
export function speechRanges(text: string): Range[] {
  return [...text.matchAll(/"[^"\n]*"|“[^”]*”|«[^»]*»|「[^」]*」|『[^』]*』/g)]
    .map((m): Range => [m.index!, m.index! + m[0].length])
    .filter(([a, b]) => !(text[a - 1] === '*' && text[b] === '*'));
}

/**
 * Single-quoted thoughts, only meaningful when the turn also has double-quoted speech (see publicView). A quoted word
 * or two without a sentence mark is more often a name, a title or an inscription ('Shinchon' on a book cover) than a
 * thought, so those are left to the desk.
 */
export function singleQuoteRanges(text: string): Range[] {
  const re = /(?<![\p{L}\p{N}])['‘](?=\S)((?:[^'‘’\n]|(?<=[\p{L}\p{N}])['’](?=[\p{L}\p{N}]))*?[^\s'‘])['’](?![\p{L}\p{N}])/gu;
  return [...text.matchAll(re)]
    .filter((m) => m[1]!.trim().split(/\s+/).length >= 3 || /[.!?…]/.test(m[1]!))
    .map((m) => [m.index!, m.index! + m[0].length]);
}

/** Text normalised for matching (whitespace runs → one space, curly quotes → straight, case kept) with an index map back. */
function normalise(text: string): { norm: string; map: number[] } {
  let norm = '';
  const map: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let c = text[i]!;
    if (/\s/.test(c)) {
      if (norm.endsWith(' ')) continue;
      c = ' ';
    } else if (c === '‘' || c === '’') c = "'";
    else if (c === '“' || c === '”') c = '"';
    norm += c;
    map.push(i);
  }
  return { norm, map };
}

/**
 * Where a verbatim span from the desk sits in the turn (tolerant to whitespace and quote style), or undefined. Models
 * sometimes copy a span with a word dropped, changed or cut off at the end ("…walked in." for "…walked in out of the
 * wet."), so when there is no exact match the span is matched word by word, allowing about one difference in seven
 * words; a span that ends a sentence is then stretched to the end of that sentence.
 */
export function locate(text: string, span: string): Range | undefined {
  const s = normalise(span.trim()).norm;
  if (s.length < 2) return undefined;
  const t = normalise(text);
  const at = t.norm.indexOf(s);
  if (at >= 0) return [t.map[at]!, t.map[at + s.length - 1]! + 1];
  return locateWords(text, span.trim());
}

const WORD = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;

function wordDistance(a: string[], b: string[]): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
}

function locateWords(text: string, span: string): Range | undefined {
  const sw = [...span.matchAll(WORD)].map((m) => m[0].toLowerCase());
  const allowed = Math.floor(sw.length / 7);
  if (sw.length < 4) return undefined;
  const tw = [...text.matchAll(WORD)].map((m) => ({ w: m[0].toLowerCase(), a: m.index!, b: m.index! + m[0].length }));
  let best: { d: number; i: number; len: number } | undefined;
  for (let len = Math.max(1, sw.length - allowed); len <= sw.length + allowed; len++)
    for (let i = 0; i + len <= tw.length; i++) {
      const d = wordDistance(sw, tw.slice(i, i + len).map((x) => x.w));
      if (d <= allowed && (!best || d < best.d || (d === best.d && Math.abs(len - sw.length) < Math.abs(best.len - sw.length)))) best = { d, i, len };
    }
  if (!best) return undefined;
  const a = tw[best.i]!.a;
  let b = tw[best.i + best.len - 1]!.b;
  // Take the punctuation right after the last word, and finish a sentence the span ended but the match did not.
  const tail = /^[.,;:!?…]*/.exec(text.slice(b))![0];
  b += tail.length;
  if (/[.!?…]$/.test(span) && !/[.!?…]/.test(tail)) {
    const rest = /^[^.!?…\n]{0,80}[.!?…]+/.exec(text.slice(b));
    if (rest) b += rest[0].length;
  }
  return [a, b];
}

const overlaps = (a: Range, b: Range) => a[0] < b[1] && b[0] < a[1];

function merge(ranges: Range[]): Range[] {
  const out: Range[] = [];
  for (const r of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

/** Removes ranges and tidies what is left: no doubled spaces, no space before punctuation, no empty paragraphs. */
function cutOut(text: string, ranges: Range[]): string {
  let out = '';
  let at = 0;
  for (const [a, b] of ranges) {
    out += text.slice(at, a);
    at = b;
  }
  out += text.slice(at);
  return out
    .split('\n')
    .map((l) => l.replace(/\*\s*\*/g, '').replace(/(?<![\p{L}\p{N}])_\s*_(?![\p{L}\p{N}])/gu, '').replace(/\(\s*\)/g, '').replace(/[ \t]{2,}/g, ' ').replace(/ ([,.;:!?…])/g, '$1').replace(/[,;:]+([.!?…])/g, '$1').replace(/^\s*[,.;:]\s*/, '').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface PublicView {
  /** What the game master reads. */
  text: string;
  /** Private parts that were cut, in order. */
  cut: string[];
  /** Actions nobody else could see, moved into a marker. */
  unseen: string[];
  /** Desk spans that were not found in the turn (logged, ignored). */
  unmatched: string[];
}

/**
 * The public version of a player's turn.
 * - 'quotes': program only — single-quoted thoughts are cut when the turn also has double-quoted speech;
 * - 'remove': the desk's private spans are cut as well (plus 'quotes');
 * - 'fence': the same spans are moved into a marked block the game master is told nobody perceived.
 * With `overheard` (characters who perceive every thought, e.g. a telepath) the cut spans come back in a block marked
 * as perceived by them only, so they can react and nobody else does.
 */
export function publicView(input: string, desk: Desk | undefined, o: { player: string; mode: 'quotes' | 'remove' | 'fence'; overheard?: string }): PublicView {
  const speech = speechRanges(input);
  const cut: Range[] = [];
  const unmatched: string[] = [];
  // Single quotes mean thoughts only next to double-quoted speech; a turn written all in single quotes may be speech.
  if (speech.length) for (const r of singleQuoteRanges(input)) if (!speech.some((s) => overlaps(s, r))) cut.push(r);
  const unseenRanges: Range[] = [];
  if (desk && o.mode !== 'quotes') {
    for (const span of desk.private ?? []) {
      const r = locate(input, span);
      if (!r) unmatched.push(span);
      else if (!speech.some((s) => overlaps(s, r))) cut.push(r);
    }
    for (const span of desk.unseen ?? []) {
      const r = locate(input, span);
      if (!r) unmatched.push(span);
      else if (!speech.some((s) => overlaps(s, r))) unseenRanges.push(r);
    }
  }
  const all = merge([...cut, ...unseenRanges]);
  const pieces = (rs: Range[]) => merge(rs).map(([a, b]) => input.slice(a, b).trim());
  const cutText = pieces(cut);
  const unseen = pieces(unseenRanges.filter((u) => !cut.some((c) => c[0] <= u[0] && u[1] <= c[1])));
  let text = cutOut(input, all);
  const markers: string[] = [];
  if (unseen.length) markers.push(`[Done unseen — nobody else notices: ${unseen.join(' … ')}]`);
  if (o.overheard && cutText.length) markers.push(`[Unspoken — only ${o.overheard} can perceive this. Everyone else knows nothing of it unless told aloud: ${cutText.join(' … ')}]`);
  else if (o.mode === 'fence' && cutText.length) markers.push(`[Only ${o.player} knows this; nobody in the story heard or saw it: ${cutText.join(' … ')}]`);
  if (desk && desk.spoke === false && !speech.length) markers.push(`[${o.player} says nothing aloud this turn.]`);
  if (!text && !markers.length) text = `[${o.player} does nothing anyone can see or hear.]`;
  if (markers.length) text = [text, ...markers].filter(Boolean).join('\n\n');
  return { text, cut: cutText, unseen, unmatched };
}
