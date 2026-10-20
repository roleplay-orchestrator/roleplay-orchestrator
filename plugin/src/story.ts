/**
 * Story threads for a long game with no set plot (docs/research/storylines.md; the owner's idea 8 of 20 Oct, reshaped by
 * what game directors, tabletop GMs and the presets in the owner's archive do). A thread is a situation, not a plan: who
 * presses and what they want, a few signs it may show up as, the open question. Each turn a cheap call reads the pace of
 * the scene and what happened to each thread; the GM gets the live threads as pressures, "possible, not scheduled", and a
 * pace hint. Threads are written by the main model in the background (after the turn, so no reply waits for it): when the
 * player asks, or — in "auto" — when no thread is live, the story has material and the scene has gone slack.
 * Kept in pluginStorage `ro.story.<character>/<chat>`, apart from the chat memory, because a background write may land
 * while a turn is being processed.
 */
import { z } from 'zod';

export type Pace = 'slack' | 'rising' | 'peak' | 'after';

export interface Thread {
  id: string;
  title: string;
  pressure: string;
  signs: string[];
  question: string;
  /** Index of the sign that may show next. */
  next: number;
  status: 'live' | 'quiet' | 'resolved';
  /** Turns in a row nobody touched it; at QUIET_AFTER it goes quiet (kept, not sent to the GM). */
  untouched: number;
  /** The player's turn number when it was written. */
  at: number;
}

export interface StoryMemory {
  threads: Thread[];
  pace?: Pace;
  /** Slack turns in a row. */
  slack: number;
  /** Turn number of the last write. */
  written?: number;
  /** A write is running since (ms); a stale one (WRITE_STALE_MS) does not block the next. */
  writing?: number;
  /** The player asked for threads in the panel: written after their next turn. */
  wanted?: boolean;
  /** The turn whose tick was applied (a swipe of it applies nothing again). */
  ticked?: string;
}

export const STORY_RULES = { minTurns: 6, slackTurns: 2, cooldown: 10, quietAfter: 12, max: 3 };
const WRITE_STALE_MS = 5 * 60_000;

export const WrittenZ = z.object({ threads: z.array(z.object({ title: z.string(), pressure: z.string(), signs: z.array(z.string()).nullish(), question: z.string().nullish() })) });
export const TickZ = z.object({
  pace: z.enum(['slack', 'rising', 'peak', 'after']),
  threads: z.array(z.object({ id: z.string(), status: z.enum(['advanced', 'resolved', 'untouched']) })).nullish(),
});

export const emptyStory = (): StoryMemory => ({ threads: [], slack: 0 });
export const liveThreads = (s: StoryMemory) => s.threads.filter((t) => t.status === 'live');

/** Threads as the prompts read them. */
export function threadsText(threads: Thread[]): string {
  return threads.map((t) => `- [${t.id}] «${t.title}» — ${t.pressure} Open question: ${t.question || '—'}. Signs: ${t.signs.map((s, i) => (i === t.next ? `(next) ${s}` : s)).join(' | ')}`).join('\n');
}

/** What the tick said, applied once per turn: pace, the slack streak, each thread advanced, resolved or left alone. */
export function applyTick(s: StoryMemory, tick: z.infer<typeof TickZ>, turnKey: string): StoryMemory {
  if (s.ticked === turnKey) return { ...s, pace: tick.pace };
  const by = new Map((tick.threads ?? []).map((x) => [x.id, x.status]));
  const threads = s.threads.map((t) => {
    if (t.status !== 'live') return t;
    const st = by.get(t.id) ?? 'untouched';
    if (st === 'resolved') return { ...t, status: 'resolved' as const };
    if (st === 'advanced') return { ...t, untouched: 0, next: Math.min(t.next + 1, Math.max(0, t.signs.length - 1)) };
    const untouched = t.untouched + 1;
    return { ...t, untouched, status: untouched >= STORY_RULES.quietAfter ? ('quiet' as const) : t.status };
  });
  return { ...s, threads, pace: tick.pace, slack: tick.pace === 'slack' ? s.slack + 1 : 0, ticked: turnKey };
}

/** Whether threads should be written after this turn (in "auto", or when the player asked). */
export function shouldWrite(s: StoryMemory, mode: 'off' | 'manual' | 'auto', turnNo: number, now: number): boolean {
  if (mode === 'off') return false;
  if (s.writing && now - s.writing < WRITE_STALE_MS) return false;
  if (s.wanted) return true;
  if (mode !== 'auto') return false;
  return !liveThreads(s).length && turnNo >= STORY_RULES.minTurns && s.slack >= STORY_RULES.slackTurns && (s.written === undefined || turnNo - s.written >= STORY_RULES.cooldown);
}

/** New threads from a write: the ones kept (same title) keep their id and progress; at most three live. */
export function mergeWritten(s: StoryMemory, written: z.infer<typeof WrittenZ>, turnNo: number): StoryMemory {
  const key = (t: string) => t.trim().toLowerCase();
  const old = new Map(s.threads.map((t) => [key(t.title), t]));
  let n = s.threads.reduce((m, t) => Math.max(m, Number(t.id.slice(1)) || 0), 0);
  const fresh: Thread[] = written.threads.slice(0, STORY_RULES.max).map((w) => {
    const had = old.get(key(w.title));
    const signs = (w.signs ?? []).map((x) => x.trim()).filter(Boolean).slice(0, 5);
    return { id: had?.id ?? `t${++n}`, title: w.title.trim(), pressure: w.pressure.trim(), signs, question: (w.question ?? '').trim(), next: had ? Math.min(had.next, Math.max(0, signs.length - 1)) : 0, status: 'live', untouched: 0, at: turnNo };
  });
  const kept = new Set(fresh.map((t) => t.id));
  // Threads the write left out stay in the panel as quiet (the player may bring one back).
  const rest = s.threads.filter((t) => !kept.has(t.id)).map((t) => (t.status === 'live' ? { ...t, status: 'quiet' as const } : t));
  return { ...s, threads: [...fresh, ...rest].slice(0, 12), written: turnNo, writing: undefined, wanted: false };
}

/** The note for the GM: the live threads as pressures, and what the pace allows. Empty when there is nothing to say. */
export function storyNote(s: StoryMemory): string {
  const live = liveThreads(s);
  const pace =
    s.pace === 'slack' && live.length
      ? '[Pace: the scene has gone slack — let one thread press a little, through a person or a thing in the world.]'
      : s.pace === 'peak'
        ? '[Pace: the scene is at its peak — add no new complication; let this one play out.]'
        : s.pace === 'after'
          ? '[Pace: things just calmed down — give the scene room to breathe before anything new.]'
          : '';
  if (!live.length) return pace;
  return [
    "[Story threads — pressures in this world, for you, not for the reader. Possible, never scheduled: the player's choices come first; let a thread surface only where it fits, through people and things in the scene, and do not resolve one early. Characters know only what they have seen.]",
    ...live.map((t) => `- «${t.title}»: ${t.pressure}${t.signs[t.next] ? ` It may show next as: ${t.signs[t.next]}.` : ''} Open question: ${t.question || '—'}`),
    pace,
  ]
    .filter(Boolean)
    .join('\n');
}
