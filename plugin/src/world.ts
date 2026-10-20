/**
 * The world as a local knows it (docs/research/world-primer.md; the owner's idea 7 of 20 Oct): a short guide to the
 * world of the current character, written before the story from its card and lorebook, without the secrets. Shown in
 * the panel only, never sent to the GM. Two ways:
 *   - quick: one call reads the setup (cut to a size) and writes the guide;
 *   - careful: the setup is read in parts for common knowledge only (world.facts), and the guide is written from those
 *     facts, so the writer never reads a secret entry. Takes many calls on a large lorebook.
 */
import { substituteMacros } from '../../src/cards/macros.ts';
import type { PromptLibrary } from '../../src/prompts/library.ts';

/** The parts of a character the guide reads, from RisuAI's character (getCharacter) or a card file. */
export interface WorldSource {
  name: string;
  description: string;
  personality?: string;
  scenario?: string;
  firstMessage?: string;
  lore: { title?: string; content: string }[];
}

/** RisuAI's character object and its lorebook entries (getCurrentLorebookEntries, or the character's own globalLore). */
export function sourceFromRisu(ch: Record<string, any>, entries?: Record<string, any>[]): WorldSource {
  const lore = (entries ?? ch.globalLore ?? []) as Record<string, any>[];
  return {
    name: String(ch.name ?? ''),
    description: String(ch.desc ?? ch.description ?? ''),
    personality: String(ch.personality ?? ''),
    scenario: String(ch.scenario ?? ''),
    firstMessage: String(ch.firstMessage ?? ''),
    lore: lore.filter((e) => typeof e?.content === 'string' && e.content.trim()).map((e) => ({ title: String(e.comment || (Array.isArray(e.key) ? e.key.join(', ') : (e.key ?? '')) || ''), content: e.content })),
  };
}

const PLAYER = 'the player';

/** The setup as one text: the card first, then each lore entry under its title; macros resolved. */
export function setupText(src: WorldSource): string {
  const parts = [
    `Name: ${src.name}`,
    src.description,
    src.personality,
    src.scenario,
    src.firstMessage && `Opening of the story:\n${src.firstMessage}`,
    ...src.lore.map((e) => `${e.title ? `[${e.title}]\n` : ''}${e.content}`),
  ];
  return substituteMacros(parts.filter((x) => x && x.trim()).join('\n\n'), { char: src.name || 'the character', user: PLAYER });
}

/** Parts of at most `size` characters, split between paragraphs. */
export function partsOf(text: string, size: number): string[] {
  const out: string[] = [];
  let cur = '';
  for (const p of text.split(/\n\s*\n/)) {
    if (cur && cur.length + p.length + 2 > size) {
      out.push(cur);
      cur = '';
    }
    // A paragraph longer than a part is cut into pieces.
    for (let i = 0; i < p.length; i += size) {
      const piece = p.slice(i, i + size);
      cur = cur ? `${cur}\n\n${piece}` : piece;
      if (cur.length >= size) {
        out.push(cur);
        cur = '';
      }
    }
  }
  if (cur) out.push(cur);
  return out;
}

export interface PrimerOptions {
  /** Who the player's character is ("a young noble of the capital"); empty for an ordinary local. */
  who?: string;
  language?: string;
  mode: 'quick' | 'careful';
  /** Quick: the most of the setup one call reads. */
  maxChars?: number;
  /** Careful: the size of a part, and the most parts read (the rest is left out and said so). */
  partChars?: number;
  maxParts?: number;
  /** How many parts are read at once. */
  parallel?: number;
  progress?: (done: number, total: number) => void;
}

export interface Primer {
  text: string;
  mode: 'quick' | 'careful';
  calls: number;
  /** Characters of the setup read, and of the whole setup. */
  read: number;
  total: number;
  /** Careful: the facts the guide was written from. */
  facts?: string[];
}

export async function writePrimer(src: WorldSource, ask: (prompt: string, role: string, about: string) => Promise<string>, prompts: PromptLibrary, o: PrimerOptions): Promise<Primer> {
  const setup = setupText(src);
  const who = o.who?.trim() ?? '';
  const language = o.language?.trim() || 'English';
  if (o.mode === 'quick') {
    const max = o.maxChars ?? 200_000;
    const text = await ask(prompts.render('world.primer', { setup: setup.slice(0, max), who, language, facts: false }).text, 'world', `the world as a local knows it, in one call (${Math.min(setup.length, max)} of ${setup.length} chars)`);
    return { text: text.trim(), mode: 'quick', calls: 1, read: Math.min(setup.length, max), total: setup.length };
  }
  // The card's own premise goes with every part: a lore entry alone may not show that its subject is kept secret.
  const premise = setupText({ ...src, firstMessage: '', lore: [] }).slice(0, 4000);
  const all = partsOf(setup, o.partChars ?? 12_000);
  const parts = all.slice(0, o.maxParts ?? 60);
  const facts: string[][] = new Array(parts.length).fill([]);
  let done = 0;
  let next = 0;
  const worker = async () => {
    while (next < parts.length) {
      const i = next++;
      const answer = await ask(prompts.render('world.facts', { part: parts[i]!, who, premise }).text, 'world:facts', `common knowledge in part ${i + 1} of ${parts.length}`);
      facts[i] = answer
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.startsWith('- '))
        .map((l) => l.slice(2).trim())
        .filter(Boolean);
      o.progress?.(++done, parts.length);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(o.parallel ?? 4, parts.length)) }, worker));
  const list = [...new Set(facts.flat())];
  const text = list.length ? await ask(prompts.render('world.primer', { setup: list.map((f) => `- ${f}`).join('\n'), who, language, facts: true }).text, 'world', `the world as a local knows it, from ${list.length} facts`) : '';
  return { text: text.trim(), mode: 'careful', calls: parts.length + (list.length ? 1 : 0), read: parts.reduce((n, p) => n + p.length, 0), total: setup.length, facts: list };
}
