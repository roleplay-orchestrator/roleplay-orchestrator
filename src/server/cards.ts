/**
 * Cards the compatibility server knows (docs/compat.md#карточки): character cards the player put in data/compat/cards
 * (PNG, CHARX or JSON, as RisuRealm, chub or SillyTavern give them). A request is matched to a card by its opening (the
 * card's greeting, which frontends send as the first answer) or by the card's description found in its system
 * messages. With a card, the server reads the setting, who hears thoughts and the output rules from the card itself —
 * every lorebook entry, not only those the frontend sent this turn — and checks image tags against the card's assets.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { readCardFile } from '../cards/files.ts';
import type { LorebookEntry, RPCard } from '../cards/types.ts';
import { mentions } from '../engine/canon.ts';

export interface ShelfCard {
  id: string;
  name: string;
  file: string;
  card: RPCard;
  assets: string[];
  greeting: Set<string>;
  core: Set<string>;
}

export interface CardMatch {
  card: ShelfCard;
  score: number;
  by: 'greeting' | 'description';
}

const SHINGLE = 5;
/** Share of the opening's (or the card description's) word runs that must be found for a match. */
export const MATCH_SCORE = 0.5;

/** Word runs of a text: card macros ({{user}}, {{char}}…) break runs; CJK text counts by characters. */
export function shingles(text: string, charName = ''): Set<string> {
  const t = text
    .replace(/\{\{\s*char\s*\}\}/gi, charName)
    .replace(/\{\{[^}]*\}\}|<[^>]*>/g, ' | ')
    .toLowerCase()
    .normalize('NFKC');
  const out = new Set<string>();
  for (const part of t.split('|')) {
    const words = (part.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}]+/gu) ?? []) as string[];
    for (let i = 0; i + SHINGLE <= words.length; i++) out.add(words.slice(i, i + SHINGLE).join(' '));
  }
  return out;
}

const share = (a: Set<string>, b: Set<string>) => {
  if (!a.size) return 0;
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n / a.size;
};

const enabled = (e: LorebookEntry) => e.enabled !== false && e.content.trim();

export class CardShelf {
  private readonly cards = new Map<string, ShelfCard>();

  constructor(readonly dir?: string) {}

  /** Reads every card file in the folder; a file that is not a card is reported, not fatal. */
  load(): { loaded: ShelfCard[]; errors: string[] } {
    const loaded: ShelfCard[] = [];
    const errors: string[] = [];
    if (!this.dir || !existsSync(this.dir)) return { loaded, errors };
    for (const f of readdirSync(this.dir).filter((x) => /\.(png|json|charx|jpe?g)$/i.test(x))) {
      try {
        loaded.push(this.add(join(this.dir, f)));
      } catch (e) {
        errors.push(`${f}: ${(e as Error).message.slice(0, 160)}`);
      }
    }
    return { loaded, errors };
  }

  add(path: string): ShelfCard {
    const { card, assets } = readCardFile(path);
    const id = createHash('sha1').update(`${card.name}\n${card.firstMessage}`).digest('hex').slice(0, 10);
    const greetings = [card.firstMessage, ...(card.alternateGreetings ?? [])].join('\n|\n');
    let coreText = [card.description, card.personality, card.scenario].join('\n|\n');
    // Cards that keep everything in the lorebook (an empty description) are known by their always-on entries.
    if (shingles(coreText).size < 20) coreText = [coreText, card.systemPrompt, card.postHistoryInstructions, ...(card.lorebook?.entries ?? []).filter((e) => e.constant && enabled(e)).map((e) => e.content)].join('\n|\n');
    const c: ShelfCard = { id, name: card.name || basename(path), file: path, card, assets, greeting: shingles(greetings, card.name), core: shingles(coreText, card.name) };
    this.cards.set(id, c);
    return c;
  }

  list(): ShelfCard[] {
    return [...this.cards.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  get(id: string): ShelfCard | undefined {
    return this.cards.get(id);
  }

  remove(id: string): boolean {
    return this.cards.delete(id);
  }

  /** The loaded card this chat is played with: by its opening, else by the card's description in the system messages. */
  match(opening: string, system: string): CardMatch | undefined {
    const o = shingles(opening);
    let sys: Set<string> | undefined;
    let best: CardMatch | undefined;
    for (const card of this.cards.values()) {
      const g = o.size >= 8 ? share(o, card.greeting) : 0;
      const d = g >= MATCH_SCORE || card.core.size < 8 ? 0 : share(card.core, (sys ??= shingles(system)));
      const m: CardMatch = g >= d ? { card, score: g, by: 'greeting' } : { card, score: d, by: 'description' };
      if (m.score >= MATCH_SCORE && (!best || m.score > best.score)) best = m;
    }
    return best;
  }
}

/** The card's text a reader takes the setup from: description, rules and every enabled lorebook entry. */
export function cardText(card: RPCard, o: { lore?: 'all' | 'constant'; greetings?: boolean } = {}): string {
  const entries = (card.lorebook?.entries ?? []).filter(enabled).filter((e) => o.lore !== 'constant' || e.constant);
  return [
    card.name && `Character: ${card.name}`,
    card.description,
    card.personality && `Personality: ${card.personality}`,
    card.scenario && `Scenario: ${card.scenario}`,
    card.systemPrompt,
    card.postHistoryInstructions,
    ...entries.map((e) => `${e.name || e.comment || (e.keys ?? []).slice(0, 3).join(', ')}:\n${e.content}`),
    ...(o.greetings ? [card.firstMessage, ...(card.alternateGreetings ?? [])].map((g) => g && `Opening:\n${g}`) : []),
  ]
    .filter((x) => x && x.trim())
    .join('\n\n');
}

/**
 * The setting for canon decisions: the card's own text, always-on lorebook entries, and the entries that name one of
 * the things being decided (whether or not the frontend sent them this turn).
 */
export function cardSettingFor(card: RPCard, terms: string[], max = 10000): string {
  const entries = (card.lorebook?.entries ?? []).filter(enabled);
  const named = entries.filter((e) => !e.constant && terms.some((t) => mentions(e.content, t) || (e.keys ?? []).some((k) => mentions(k, t) || mentions(t, k))));
  const parts = [card.description, card.personality && `Personality: ${card.personality}`, card.scenario && `Scenario: ${card.scenario}`, ...entries.filter((e) => e.constant).map((e) => e.content), ...named.map((e) => `${e.name || e.comment || ''}\n${e.content}`)];
  return parts
    .filter((x) => x && x.trim())
    .join('\n\n')
    .slice(0, max);
}

/** Tags that name an asset: <img src="name">, and Risu's {{img::name}}, {{asset::name}}, {{emotion::name}}, {{raw::name}}. */
const ASSET_TAG = /(<img\s+src=")([^"<>]{1,120})(")|(\{\{(?:img|image|asset|emotion|raw|bg)::)([^}]{1,120})(\}\})/gi;

const key = (s: string) =>
  s
    .toLowerCase()
    .replace(/\.(png|jpe?g|webp|gif)$/i, '')
    .replace(/[\s_-]+/g, '_');

/**
 * Image tags against the card's assets: a name that differs only in case or separators is put right; a name without
 * the character's prefix ("surprised") gets the prefix of the character named last before it (in `before` or the
 * text), when that asset exists. Other unknown names stay and are reported.
 */
export function fixAssets(text: string, assets: string[], before = ''): { text: string; fixed: [string, string][]; unknown: string[] } {
  const fixed: [string, string][] = [];
  const unknown: string[] = [];
  if (!assets.length || !/<img|\{\{/i.test(text)) return { text, fixed, unknown };
  const { exact, byKey, prefixes } = indexOf(assets);
  const out = text.replace(ASSET_TAG, (whole, a1: string, n1: string, z1: string, a2: string, n2: string, z2: string, at: number) => {
    const name = (n1 ?? n2)!.trim();
    if (exact.has(name)) return whole;
    let to = byKey.get(key(name));
    if (!to) {
      const ctx = (before + text.slice(0, at)).slice(-1500).toLowerCase();
      const who = prefixes
        .map((p) => ({ p, i: ctx.lastIndexOf(p.toLowerCase()) }))
        .filter((x) => x.i >= 0 && byKey.has(key(`${x.p}_${name}`)))
        .sort((x, y) => y.i - x.i);
      if (who[0]) to = byKey.get(key(`${who[0].p}_${name}`));
    }
    if (!to) {
      unknown.push(name);
      return whole;
    }
    fixed.push([name, to]);
    return n1 !== undefined ? `${a1}${to}${z1}` : `${a2}${to}${z2}`;
  });
  return { text: out, fixed, unknown };
}

const indexes = new WeakMap<string[], { exact: Set<string>; byKey: Map<string, string>; prefixes: string[] }>();

/** Asset names by exact name, by a loose key (case, separators, extension) and by character prefix; built once per list. */
function indexOf(assets: string[]): { exact: Set<string>; byKey: Map<string, string>; prefixes: string[] } {
  let x = indexes.get(assets);
  if (!x) {
    const bare = (a: string) => a.replace(/\.(png|jpe?g|webp|gif)$/i, '');
    x = { exact: new Set(assets.flatMap((a) => [a, bare(a)])), byKey: new Map(assets.map((a) => [key(a), bare(a)])), prefixes: [...new Set(assets.map((a) => a.split('_')[0]!).filter((p) => p.length > 1))] };
    indexes.set(assets, x);
  }
  return x;
}

/** Streams text through fixAssets: a piece that may be the start of an asset tag is held back until the tag closes. */
export class AssetStream {
  private held = '';
  private seen = '';
  readonly fixed: [string, string][] = [];
  readonly unknown: string[] = [];

  constructor(private readonly assets: string[]) {}

  push(chunk: string): string {
    const s = this.held + chunk;
    const open = Math.max(s.lastIndexOf('<'), s.lastIndexOf('{{'), s.endsWith('{') && !s.endsWith('{{') ? s.length - 1 : -1);
    const tail = open >= 0 ? s.slice(open) : '';
    const maybeTag = tail.length < 200 && (/^<(i(m(g(\s[^>]*)?)?)?)?$/i.test(tail) || /^\{(\{[^}]*\}?)?$/.test(tail));
    this.held = maybeTag ? tail : '';
    return this.fix(maybeTag ? s.slice(0, open) : s);
  }

  end(): string {
    const s = this.held;
    this.held = '';
    return this.fix(s);
  }

  private fix(s: string): string {
    if (!s) return s;
    const r = fixAssets(s, this.assets, this.seen.slice(-1500));
    this.seen = (this.seen + s).slice(-3000);
    for (const f of r.fixed) if (!this.fixed.some(([a]) => a === f[0])) this.fixed.push(f);
    for (const u of r.unknown) if (!this.unknown.includes(u)) this.unknown.push(u);
    return r.text;
  }
}
