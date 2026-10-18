/**
 * The format keeper (docs/research/format-keeper.md; the owner's idea): many cards require output elements besides the
 * story — HUD lines, status windows, image or emotion tags, dice lines. Models keep the ones required at a fixed place
 * in every reply and drop the ones that need a judgment ("an image when the expression changes"), the more so when the
 * rule sits far from the end of a long context and the card strips earlier elements from the history.
 *
 * Three parts, each optional:
 * - read: the setup is read once per paragraph (src/engine/paragraphs.ts) into elements with a detection pattern;
 * - remind: a short list of the elements goes right before the answer (no extra call);
 * - repair: after the answer, a small call returns insertions after numbered paragraphs; the program inserts them, so
 *   the reply's own words never change, and keeps only insertions that match a missing element's pattern.
 * Every check is noted for statistics (the judge part of the owner's idea).
 */
import { z } from 'zod';
import type { PromptLibrary } from '../prompts/library.ts';
import { readByParagraph } from './paragraphs.ts';

export const ElementZ = z.object({
  name: z.string(),
  when: z.enum(['every_reply', 'condition']),
  condition: z.string().nullish(),
  place: z.string().nullish(),
  per: z.string().nullish(),
  format: z.string(),
  example: z.string().nullish(),
  pattern: z.string(),
});
export const ElementsZ = z.object({ elements: z.array(ElementZ) });
/** An element as read, with the chunk of rules it was read from (lists of allowed tags often sit in other paragraphs). */
export type FormatElement = z.infer<typeof ElementZ> & { source?: string };

export interface KeptElement extends FormatElement {
  /** The detection pattern, when it compiles. */
  re?: RegExp;
  /** The pattern matches the rule's own example (or template): counts are trusted only then. */
  verified: boolean;
  /** The rules this element was read from (the whole chunk: its tag lists included), for the repair call. */
  rules: string;
}

export const InsertionsZ = z.object({ insertions: z.array(z.object({ after: z.number().int(), text: z.string() })) });

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');

/** A distinctive literal piece of a template ("<img src=", "[HUD_SARIERA:"), to tell which paragraph a rule came from. */
function anchorOf(e: FormatElement): string[] {
  const literal = (s: string) => (s.match(/[^A-Za-z_\s|]*[A-Za-z_]+[^A-Za-z_\s|]+/g) ?? []).filter((x) => x.length >= 4);
  return [...literal(e.format).slice(0, 2), ...(e.example ? literal(e.example).slice(0, 1) : [])];
}

function compile(e: FormatElement): { re?: RegExp; verified: boolean } {
  try {
    const re = new RegExp(e.pattern, 'gu');
    const probe = e.example ?? e.format;
    re.lastIndex = 0;
    const verified = re.test(probe);
    re.lastIndex = 0;
    return { re, verified };
  } catch {
    return { verified: false };
  }
}

/** The output elements a setup requires, merged by name, with the paragraphs that state them. */
export async function readFormat(setup: string, read: (chunk: string) => Promise<FormatElement[]>, cache: Map<string, FormatElement[]>, o: { rethrow?: (e: unknown) => boolean } = {}): Promise<{ elements: KeptElement[]; read: number }> {
  const withSource = async (chunk: string) => (await read(chunk)).map((e) => ({ ...e, source: chunk }));
  const r = await readByParagraph(setup, withSource, { cache, owns: (e, p) => anchorOf(e).some((a) => p.includes(a)) || p.toLowerCase().includes(norm(e.name)), ...o });
  const byName = new Map<string, KeptElement>();
  for (const { item } of r.found) {
    const k = norm(item.name);
    if (byName.has(k)) continue;
    const { source, ...rest } = item;
    byName.set(k, { ...rest, ...compile(item), rules: (source ?? '').slice(0, 12000) });
  }
  return { elements: [...byName.values()], read: r.read };
}

export interface ElementCheck {
  name: string;
  when: FormatElement['when'];
  count: number;
  /** true — present; false — required in every reply and absent; undefined — cannot tell (a condition, or an unverified pattern). */
  ok: boolean | undefined;
}

/** Counts each element in a reply. */
export function checkReply(elements: KeptElement[], reply: string): ElementCheck[] {
  return elements.map((e) => {
    const count = e.re ? (reply.match(new RegExp(e.re.source, 'gu')) ?? []).length : 0;
    const ok = !e.re || !e.verified ? undefined : count > 0 ? true : e.when === 'every_reply' ? false : undefined;
    return { name: e.name, when: e.when, count, ok };
  });
}

/** The reminder that goes right before the answer: what this story requires in every reply. */
export function formatReminder(elements: KeptElement[]): string {
  if (!elements.length) return '';
  const line = (e: KeptElement) =>
    `- ${e.name}: ${e.format.replace(/\s+/g, ' ').slice(0, 200)} — ${e.when === 'every_reply' ? `in every reply${e.per === 'character' ? ', one for each character present' : ''}` : `whenever ${e.condition ?? 'the rules say'}`}${e.place && e.place !== 'anywhere' ? ` (${e.place.replace(/_/g, ' ')})` : ''}.`;
  return `[Output this story's rules require — the reader's app turns these into pictures and panels, so do not skip them:\n${elements.map(line).join('\n')}]`;
}

/** Paragraphs of a reply (split at blank lines) with their numbers, for the repair call. */
export function paragraphsOf(reply: string): string[] {
  return reply
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
}

export function numbered(reply: string): string {
  return paragraphsOf(reply)
    .map((p, i) => `[${i + 1}] ${p}`)
    .join('\n\n');
}

/**
 * Inserts elements after numbered paragraphs. Only an insertion that matches the pattern of one of the elements asked
 * for is kept (the repair call cannot slip prose in); the reply's own text, spacing included, stays as it was.
 * `appended` are the kept insertions after the last paragraph (all a streamed reply can still get).
 */
export function applyInsertions(reply: string, insertions: { after: number; text: string }[], asked: KeptElement[]): { text: string; added: string[]; dropped: string[]; appended: string[] } {
  const pieces = reply.split(/(\n\s*\n)/);
  // Indexes of the pieces that are paragraphs (non-empty text between blank lines), in order.
  const paraAt = pieces.map((p, i) => (i % 2 === 0 && p.trim() ? i : -1)).filter((i) => i >= 0);
  const after = new Map<number, string[]>();
  const added: string[] = [];
  const dropped: string[] = [];
  const fits = (t: string) => asked.some((e) => e.re && new RegExp(`^(?:${e.re.source})$`, 'u').test(t));
  for (const x of insertions) {
    const t = x.text.trim();
    if (!t || x.after < 0) {
      if (t) dropped.push(t);
      continue;
    }
    // One insertion may bundle several elements on separate lines (an image tag and two HUD lines): each run of
    // lines that forms one element on its own is kept, the rest dropped.
    const kept: string[] = [];
    if (fits(t)) kept.push(t);
    else {
      const lines = t.split(/\n+/).map((l) => l.trim()).filter(Boolean);
      for (let i = 0; i < lines.length; ) {
        let j = lines.length;
        while (j > i && !fits(lines.slice(i, j).join('\n'))) j--;
        if (j > i) {
          kept.push(lines.slice(i, j).join('\n'));
          i = j;
        } else dropped.push(lines[i++]!);
      }
    }
    if (!kept.length) continue;
    const at = Math.min(x.after, paraAt.length);
    after.set(at, [...(after.get(at) ?? []), ...kept]);
    added.push(...kept);
  }
  const out = [...pieces];
  for (const [at, texts] of after) {
    if (at === 0) {
      const first = paraAt[0] ?? 0;
      out[first] = `${texts.join('\n\n')}\n\n${out[first] ?? ''}`;
    } else {
      const i = paraAt[at - 1]!;
      out[i] = `${out[i]!.replace(/\s+$/, '')}\n\n${texts.join('\n\n')}${out[i]!.match(/\s+$/)?.[0] ?? ''}`;
    }
  }
  return { text: out.join(''), added, dropped, appended: after.get(paraAt.length) ?? [] };
}

export interface Repaired {
  text: string;
  /** Insertions after the last paragraph: all a streamed reply can still get. */
  appended: string[];
  checks: ElementCheck[];
  added: string[];
  dropped: string[];
}

/**
 * Checks a reply and, when elements are missing, asks for insertions (`ask` gets the rendered prompt) and applies them.
 * `endOnly`: the reply was streamed already, so only insertions after its last paragraph are kept.
 */
export async function repairReply(text: string, elements: KeptElement[], prompts: PromptLibrary, ask: (prompt: string) => Promise<{ after: number; text: string }[]>, endOnly = false): Promise<Repaired> {
  const checks = checkReply(elements, text);
  // A streamed reply can only get what goes after it: elements placed inside the text are not asked for (a call
  // that could only be thrown away).
  const missing = missingOf(elements, checks).filter((e) => !endOnly || /end/i.test(e.place ?? ''));
  if (!missing.length) return { text, appended: [], checks, added: [], dropped: [] };
  const list = missing.map((e) => `- ${e.name} (${e.format.replace(/\s+/g, ' ').slice(0, 160)}): ${e.when === 'every_reply' ? 'required in every reply' : `required when ${e.condition ?? 'the rules say'}`}`).join('\n');
  const rules = [...new Set(missing.map((e) => e.rules))].join('\n\n').slice(0, 12000);
  const insertions = await ask(prompts.render('format.repair', { rules, reply: numbered(text), missing: list }).text);
  const last = paragraphsOf(text).length;
  const usable = endOnly ? insertions.filter((x) => x.after >= last) : insertions;
  const out = applyInsertions(text, usable, missing);
  const late = insertions.length - usable.length;
  return { text: out.text, appended: out.appended, checks, added: out.added, dropped: [...out.dropped, ...(late ? [`${late} inside the streamed text`] : [])] };
}

/** What the repair call is told is missing: elements required every reply and absent, and conditional ones absent. */
export function missingOf(elements: KeptElement[], checks: ElementCheck[]): KeptElement[] {
  return elements.filter((e, i) => e.re && e.verified && checks[i]!.count === 0);
}
