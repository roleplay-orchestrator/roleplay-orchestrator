/**
 * Minimal card import (ROADMAP stage 5, the first slice): a CCv3 or CCv2 JSON card — the `card.json` of a CHARX, a
 * Risu JSON export, or the JSON inside a PNG's ccv3/chara chunk — becomes an RPCard with its lorebook. Risu-specific
 * data (extensions.risuai, CBS beyond {{char}}/{{user}}, regex scripts, triggers) is kept in `extensions` and not run.
 */
import { readFileSync } from 'node:fs';
import type { Lorebook, LorebookEntry, RPCard } from './types.ts';

type Json = Record<string, unknown>;
const str = (x: unknown): string => (typeof x === 'string' ? x : '');
const strs = (x: unknown): string[] => (Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string') : []);

function entryOf(e: Json, i: number): LorebookEntry {
  const ext = (e.extensions as Json | undefined) ?? {};
  return {
    id: (e.id as string | number | undefined) ?? i,
    keys: strs(e.keys),
    secondaryKeys: strs(e.secondary_keys),
    selective: e.selective === true,
    constant: e.constant === true,
    content: str(e.content),
    enabled: e.enabled !== false,
    insertionOrder: typeof e.insertion_order === 'number' ? e.insertion_order : undefined,
    priority: typeof e.priority === 'number' ? e.priority : undefined,
    caseSensitive: e.case_sensitive === true,
    useRegex: e.use_regex === true || ext.risu_regex === true,
    name: str(e.name) || undefined,
    comment: str(e.comment) || undefined,
    extensions: ext,
  };
}

/** A CCv3/CCv2 card object (with or without the {spec, data} wrapper) → RPCard. */
export function cardFromJson(json: unknown): RPCard {
  const root = json as Json;
  const d = ((root.data as Json | undefined) ?? root) as Json;
  const book = d.character_book as Json | undefined;
  const lorebook: Lorebook | undefined = book
    ? {
        name: str(book.name) || undefined,
        scanDepth: typeof book.scan_depth === 'number' ? book.scan_depth : undefined,
        tokenBudget: typeof book.token_budget === 'number' ? book.token_budget : undefined,
        recursiveScanning: book.recursive_scanning === true,
        entries: ((book.entries as Json[] | undefined) ?? []).map(entryOf),
        extensions: (book.extensions as Json | undefined) ?? {},
      }
    : undefined;
  return {
    name: str(d.name),
    description: str(d.description),
    personality: str(d.personality),
    scenario: str(d.scenario),
    firstMessage: str(d.first_mes),
    alternateGreetings: strs(d.alternate_greetings),
    exampleMessages: str(d.mes_example),
    systemPrompt: str(d.system_prompt),
    postHistoryInstructions: str(d.post_history_instructions),
    creatorNotes: str(d.creator_notes) || undefined,
    lorebook,
    extensions: (d.extensions as Json | undefined) ?? {},
  };
}

export function loadCardFile(path: string): RPCard {
  return cardFromJson(JSON.parse(readFileSync(path, 'utf8')));
}
