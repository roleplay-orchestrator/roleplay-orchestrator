/**
 * Recall over the hidden part of a long chat (docs/research/agent-gm.md, "history as a tool"): the GM sees only
 * a recent window and searches the older turns verbatim. Nothing is rewritten, so nothing is lost to
 * re-summarizing (docs/research/long-game.md); the search is plain BM25 over turns, no model call.
 */
import type { ChatMessage } from '../llm/types.ts';

export interface RecallHit {
  turn: number;
  /** The player's input of that turn (with any director note), if any. */
  player?: string;
  /** The game master's passage(s) of that turn. */
  gm: string;
}

const STOP = new Set(
  'the and for are but not you your yours with this that these those from have has had was were will would could should there their they them then than what when where which who whom why how all any can did does doing into about over under again some such only own same very just also more most other our out off its his her hers him she he i me my we us of to in on at by an or as be is it if so no do up a'.split(' '),
);

/** Lowercase word stems: letters and digits, without stop words and with light English suffix stripping. */
export function terms(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((w) => w.length > 2 && !STOP.has(w))
    .map((w) => (w.length > 5 ? w.replace(/(ing|ed)$/, '') : w))
    .map((w) => (w.length > 3 && !w.endsWith('ss') ? w.replace(/s$/, '') : w));
}

/** Splits a chat into turns: a player's input and the passages that answer it (turn 0 is the opening). */
export function turnsOf(chat: ChatMessage[]): RecallHit[] {
  const out: RecallHit[] = [];
  for (const m of chat) {
    if (m.role === 'user') out.push({ turn: (out.at(-1)?.turn ?? 0) + 1, player: m.content, gm: '' });
    else if (!out.length) out.push({ turn: 0, gm: m.content });
    else out.at(-1)!.gm = out.at(-1)!.gm ? `${out.at(-1)!.gm}\n\n${m.content}` : m.content;
  }
  return out;
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** The best-matching turns of `hidden` for the query (at most k), in story order; long texts are cut. */
export function recall(hidden: ChatMessage[], query: string, k = 5, maxChars = 1500): RecallHit[] {
  const turns = turnsOf(hidden);
  const docs = turns.map((t) => terms(`${t.player ?? ''}\n${t.gm}`));
  const q = [...new Set(terms(query))];
  if (!q.length || !docs.length) return [];
  const avg = docs.reduce((s, d) => s + d.length, 0) / docs.length || 1;
  const df = new Map(q.map((t) => [t, docs.filter((d) => d.includes(t)).length]));
  const scored = docs.map((d, i) => {
    let score = 0;
    for (const t of q) {
      const tf = d.filter((x) => x === t).length;
      if (!tf) continue;
      const idf = Math.log(1 + (docs.length - df.get(t)! + 0.5) / (df.get(t)! + 0.5));
      score += (idf * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * d.length) / avg));
    }
    return { i, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
    .sort((a, b) => a.i - b.i)
    .map(({ i }) => ({ turn: turns[i]!.turn, ...(turns[i]!.player !== undefined ? { player: cut(turns[i]!.player!, maxChars) } : {}), gm: cut(turns[i]!.gm, maxChars) }));
}
