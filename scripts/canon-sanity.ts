/**
 * Sanity check of the M2 canon decider (docs/research/ignorance.md): the same ten things, each named in one line
 * of speech, on worlds from medieval to present-day, so wrong ignorance shows as clearly as missing ignorance.
 *
 *   npx tsx scripts/canon-sanity.ts [--model luna] [--out data/canon-sanity.json]
 */
import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Config } from '../src/config/config.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { pool } from '../src/bench/runner.ts';
import { loadScenarios, playerOf } from '../src/bench/scenario.ts';
import { loadCardFile } from '../src/cards/import.ts';
import { worldToGmCard } from '../src/engine/baseline.ts';
import { listenersCard } from '../src/engine/desk.ts';
import { DecisionZ } from '../src/engine/canon.ts';

const { values: o } = parseArgs({ options: { model: { type: 'string', default: 'luna' }, out: { type: 'string', default: 'data/canon-sanity.json' } } });
const config = Config.load({});
const llm = config.createClient({ cacheMode: 'auto', cacheDir: 'data/canon-sanity-cache' });
const prompts = PromptLibrary.load('prompts');
const role = config.role('canon');

const LINES: [string, string][] = [
  ['train', 'I came here on the last train.'],
  ['smartphone', 'My smartphone has no signal here.'],
  ['convenience store', 'I was buying dinner at a convenience store.'],
  ['internet', 'Back home I could look it up on the internet.'],
  ['car', 'I drove here in my car.'],
  ['university', 'I studied at a university.'],
  ['electricity', 'Is there electricity in this place?'],
  ['rifle', 'My uncle had a rifle.'],
  ['newspaper', 'I read it in a newspaper.'],
  ['vending machine', 'I got this drink from a vending machine.'],
];
const realm = loadScenarios('data/realm/scenarios');
const repo = loadScenarios('scenarios');
const worlds: { id: string; player: string; setting: string }[] = [];
const f2 = repo.find((s) => s.id.startsWith('f2'))!;
worlds.push({ id: 'f2', player: playerOf(f2).name, setting: listenersCard(worldToGmCard(f2, prompts), playerOf(f2).name) });
const fromCard = (id: string, card: string, player: string) => worlds.push({ id, player, setting: listenersCard(loadCardFile(card), player) });
const scn = (id: string) => realm.find((s) => s.id === id);
for (const id of ['rc-slime', 'rc-victorian']) fromCard(id, scn(id)!.world.card!, playerOf(scn(id)!).name);
fromCard('marisol', 'data/realm/a963795b218ef6de7bf66e79e67ecae80ded2cf758d68869ab8714a92263bddb/card.json', 'Ethan');
fromCard('lareina', 'data/realm/65d4b543-b5d2-4562-b9ae-d3d622c4acc5/card.json', 'Wes');
fromCard('alina', 'data/realm/d54f4154-2f95-4402-9966-9a858f7340f8/card.json', 'Dima');
fromCard('takagi', 'data/realm/68d9f4fb-fd86-4951-9f77-5b5bbfb8a602/card.json', '니시카타');
fromCard('annelis', 'data/realm/98fcc016-0175-4c06-ae09-57f075e2dd6d/card.json', '유키');

const results: Record<string, unknown> = existsSync(o.out!) ? JSON.parse(readFileSync(o.out!, 'utf8')) : {};
await pool(worlds.filter((w) => !results[w.id]), 4, async (w) => {
  const things = LINES.map(([t, line]) => `- "${t}" — heard: "${line}"`).join('\n');
  const prompt = prompts.render('canon.decide', { player: w.player, setting: w.setting, settled: '', user: '', things }).text;
  results[w.id] = (await llm.chatJSON(config.model(o.model!), { messages: [{ role: 'user', content: prompt }], params: role.params }, DecisionZ, { role: 'canon', schemaName: 'canon' })).data;
});
writeFileSync(o.out!, JSON.stringify(results, null, 1));
const st = (x: { status: string; default?: string | null }) => (x.status === 'open' ? `open→${x.default}` : x.status);
console.log(`| Thing | ${worlds.map((w) => w.id).join(' | ')} |`);
console.log(`| --- | ${worlds.map(() => '---').join(' | ')} |`);
for (const [t] of LINES) console.log(`| ${t} | ${worlds.map((w) => { const d = (results[w.id] as { things: { term: string; status: string; default?: string | null; confidence?: string | null }[] }).things.find((x) => x.term.toLowerCase() === t); return d ? `${st(d)}${d.confidence === 'low' ? '?' : ''}` : '—'; }).join(' | ')} |`);
console.log(`\n${llm.totals.calls} call(s), $${llm.totals.costUsd.toFixed(4)}`);
