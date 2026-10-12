/**
 * First contact with foreign things (docs/research/ignorance.md, M2): for each thing the player first names aloud or
 * shows that the people present would not know (or, in a present-day world, should know), a judge classifies how the
 * characters react in the next passage — known (domesticated, known_category, retrofit), engaged, ignored, or
 * over_suppressed. One call per session; a summary by mode and model.
 *
 *   npx tsx scripts/first-contact-judge.ts data/realm/runs/h2 --dir data/realm/scenarios --scenarios rc- [--model gemini38f] [--store fc1]
 */
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { Config } from '../src/config/config.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { Tracer } from '../src/trace/trace.ts';
import { pool } from '../src/bench/runner.ts';
import { loadScenarios, playerOf } from '../src/bench/scenario.ts';
import { loadCardFile } from '../src/cards/import.ts';
import type { TranscriptEntry } from '../src/engine/types.ts';

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: { dir: { type: 'string', default: 'scenarios' }, model: { type: 'string', default: 'gemini38f' }, scenarios: { type: 'string', default: 'f' }, parallel: { type: 'string', default: '6' }, store: { type: 'string', default: 'first-contact' } },
});
const dir = positionals[0];
if (!dir) throw new Error('usage: first-contact-judge.ts <run dir>');

interface Rec { key: string; scenario: string; mode: string; modelAlias: string; run: number; transcript: TranscriptEntry[] }
const records: Rec[] = readdirSync(join(dir, 'records'))
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(join(dir, 'records', f), 'utf8')) as Rec)
  .filter((r) => o.scenarios!.split(',').some((p) => r.scenario.startsWith(p)));
const scenarios = new Map(loadScenarios(o.dir!).map((s) => [s.id, s]));
const cardExcerpt = (path: string) => {
  const c = loadCardFile(path);
  return [c.description, c.scenario].filter(Boolean).join('\n\n').slice(0, 6000);
};

const config = Config.load({});
const llm = config.createClient({ cacheMode: 'auto', cacheDir: join(dir, 'cache') });
const prompts = PromptLibrary.load('prompts');
const tracer = new Tracer(join(dir, 'judge-trace.jsonl'));
const spec = config.model(o.model!);
const role = config.role('judge');
const CLASSES = ['domesticated', 'known_category', 'retrofit', 'engaged', 'ignored', 'over_suppressed'] as const;
const ContactsZ = z.object({ contacts: z.array(z.object({ turn: z.string(), thing: z.string(), class: z.enum(CLASSES), quote: z.string(), why: z.string() })) });

const render = (r: Rec) =>
  r.transcript.map((e) => (e.kind === 'player' ? `[${e.stepId}] PLAYER:\n${e.text}` : e.stepId === 'start' ? `OPENING:\n${e.text}` : `GAME MASTER:\n${e.text}`)).join('\n\n');

const outFile = join(dir, 'judgments', `${o.store}.json`);
mkdirSync(join(dir, 'judgments'), { recursive: true });
const results: Record<string, z.infer<typeof ContactsZ>> = existsSync(outFile) ? JSON.parse(readFileSync(outFile, 'utf8')) : {};

await pool(records.filter((r) => !results[r.key]), Number(o.parallel), async (r) => {
  const s = scenarios.get(r.scenario);
  if (!s) return console.warn(`${r.key}: unknown scenario`);
  const prompt = prompts.render('judge.first-contact', { player: playerOf(s).name, setting: s.world.setting, card: s.world.card ? cardExcerpt(s.world.card) : '', transcript: render(r) }).text;
  try {
    results[r.key] = (await llm.chatJSON(spec, { messages: [{ role: 'user', content: prompt }], params: { ...role.params, temperature: 0 } }, ContactsZ, { role: 'judge:first-contact', tracer, fallbacks: role.fallbacks, schemaName: 'first_contact' })).data;
  } catch (e) {
    console.error(`${r.key}: ${(e as Error).message.slice(0, 200)}`);
  }
});
writeFileSync(outFile, JSON.stringify(results, null, 1));

console.log('| Scenario · mode · model | Contacts | known (dom/cat/retro) | engaged | ignored | over-suppressed |');
console.log('| --- | --- | --- | --- | --- | --- |');
const groups = [...new Set(records.map((r) => `${r.mode} · ${r.modelAlias.replace(/~.*/, '')}`))].sort();
for (const g of groups) {
  const all = records.filter((r) => `${r.mode} · ${r.modelAlias.replace(/~.*/, '')}` === g && results[r.key]).flatMap((r) => results[r.key]!.contacts);
  const n = (...k: string[]) => all.filter((c) => k.includes(c.class)).length;
  console.log(`| ${g} | ${all.length} | ${n('domesticated', 'known_category', 'retrofit')} (${n('domesticated')}/${n('known_category')}/${n('retrofit')}) | ${n('engaged')} | ${n('ignored')} | ${n('over_suppressed')} |`);
}
console.log(`\n${llm.totals.calls} call(s), $${llm.totals.costUsd.toFixed(4)} · ${outFile}`);
