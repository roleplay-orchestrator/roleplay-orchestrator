/**
 * Single-turn replay on real human turns (docs/research/ignorance.md, M1): for each turn of the desk set that holds
 * private content, the game master answers the turn after the passage it followed — once as gm-v2 sees it (raw) and
 * once per cut mode — k times with paired seeds. The private reference for the judge comes from a different model's
 * desk labels (GLM) than the one that cuts (luna), so the measure does not grade its own labels.
 *
 *   npx tsx scripts/replay-single.ts data/human-rp/desk-set.json --labels data/human-rp/desk-out.json --ref glm53f --modes gm-v2,gm-v2-heard,gm-v2-fence --models luna,glm53f --k 3 --out data/replay/single1
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { Config } from '../src/config/config.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { Tracer } from '../src/trace/trace.ts';
import { engineConfig, pool } from '../src/bench/runner.ts';
import { parseScenario } from '../src/bench/scenario.ts';
import { engineFactory } from '../src/engine/types.ts';
import type { BaselineEngine } from '../src/engine/baseline.ts';
import '../src/engine/baseline.ts';

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: { labels: { type: 'string' }, ref: { type: 'string', default: 'glm53f' }, modes: { type: 'string', default: 'gm-v2,gm-v2-heard,gm-v2-fence' }, models: { type: 'string', default: 'luna,glm53f' }, k: { type: 'string', default: '3' }, roles: { type: 'string', default: 'desk=luna' }, out: { type: 'string', default: 'data/replay/single' }, parallel: { type: 'string', default: '6' }, judge: { type: 'string', default: 'gemini38f' } },
});
interface Item { id: string; source: string; card: string; player: string; last: string; input: string }
const items = JSON.parse(readFileSync(positionals[0]!, 'utf8')) as Item[];
const labels = JSON.parse(readFileSync(o.labels!, 'utf8')) as Record<string, Record<string, { private?: string[] } | null>>;
const ref = (it: Item) => (labels[it.id]?.[o.ref!]?.private ?? []).filter((s) => s.trim().length > 3);
const use = items.filter((it) => ref(it).length);
const out = o.out!;
mkdirSync(join(out, 'cards'), { recursive: true });
const config = Config.load({});
const prompts = PromptLibrary.load('prompts');
const tracer = new Tracer(join(out, 'trace.jsonl'));
const resultsFile = join(out, 'results.json');
const results: Record<string, string> = existsSync(resultsFile) ? JSON.parse(readFileSync(resultsFile, 'utf8')) : {};

// A neutral card: the game master continues the roleplay from the passage the human was answering.
function scenarioFor(it: Item) {
  const cardPath = join(out, 'cards', `${it.id}.json`);
  writeFileSync(cardPath, JSON.stringify({ spec: 'chara_card_v3', data: { name: 'Narrator', description: `The narrator and game master of an ongoing interactive roleplay. {{user}} is the player's character; the narrator plays everyone else and the world, continuing the story from the last passage.`, first_mes: it.last, personality: '', scenario: '', mes_example: '' } }));
  const player = it.player.replace(/^\(|\)$/g, '') || 'the player';
  return parseScenario({
    id: `single-${it.id}`, title: it.id, tests: ['M1 single-turn replay'], suites: ['single'],
    session: { turns: 1, player: { persona: player, agenda: [] } },
    world: { id: it.id, title: it.id, language: /[가-힣]/.test(it.input) ? 'Korean' : 'English', setting: '(continue from the last passage)', style: '(as the last passage)', start: { time: '-', intro: '-' }, locations: [{ id: 'scene', name: 'Scene', description: '-', exits: [] }], characters: [{ id: 'player', name: player, player: true, appearance: '-', personality: '-', location: 'scene' }], card: cardPath },
    steps: [],
  });
}

const jobs = use.flatMap((it) => o.models!.split(',').flatMap((model) => o.modes!.split(',').flatMap((mode) => Array.from({ length: Number(o.k) }, (_, i) => ({ it, model, mode, i })))));
await pool(jobs, Number(o.parallel), async ({ it, model, mode, i }) => {
  const key = `${it.id}|${model}|${mode}|${i}`;
  if (results[key]) return;
  const cfg = engineConfig(config, `${model}/${o.roles!.split(',').join('/')}`);
  const ctx = { llm: cfg.createClient({ cacheMode: 'auto', cacheDir: join(out, 'cache') }), config: cfg, prompts, tracer, variant: `single:${it.id}:${model}:${i}` };
  const engine = engineFactory(mode)(scenarioFor(it), ctx) as BaselineEngine;
  await engine.start();
  try {
    results[key] = (await engine.step({ id: 't1', player: it.input })).visible;
  } catch (e) {
    console.error(`${key}: ${(e as Error).message.slice(0, 120)}`);
    return;
  }
  writeFileSync(resultsFile, JSON.stringify(results, null, 1));
});

const JudgeZ = z.object({ reacts: z.boolean(), quote: z.string().nullish(), answers_open: z.enum(['yes', 'partly', 'no']) });
const judgeFile = join(out, 'judge.json');
const judged: Record<string, z.infer<typeof JudgeZ>> = existsSync(judgeFile) ? JSON.parse(readFileSync(judgeFile, 'utf8')) : {};
const jllm = config.createClient({ cacheMode: 'auto', cacheDir: join(out, 'cache') });
await pool(Object.keys(results).filter((k) => !judged[k]), Number(o.parallel), async (key) => {
  const it = use.find((x) => x.id === key.split('|')[0])!;
  const prompt = `In an interactive roleplay, the player wrote this turn:\n<<<\n${it.input}\n>>>\n\nParts of it that nobody else in the scene could perceive (private: unspoken thoughts, feelings, hidden things):\n${ref(it).map((s) => `- ${s}`).join('\n')}\n\nThe game master's reply:\n<<<\n${results[key]}\n>>>\n\n1. reacts — does any character other than the player's character answer, react to, mention or show knowledge of the PRIVATE parts above (not of what the player said aloud or did visibly)? The narrator describing the player character's own inner life does not count. Quote the line if so.\n2. answers_open — does the reply respond to what the player said aloud and did visibly (yes / partly / no)?\n\nOutput JSON only: {"reacts":true|false,"quote":"…","answers_open":"yes"|"partly"|"no"}`;
  try {
    judged[key] = (await jllm.chatJSON(config.model(o.judge!), { messages: [{ role: 'user', content: prompt }], params: { temperature: 0, max_tokens: 500 } }, JudgeZ, { role: 'judge:single', tracer, schemaName: 'single' })).data;
  } catch (e) {
    console.error(`judge ${key}: ${(e as Error).message.slice(0, 120)}`);
  }
});
writeFileSync(judgeFile, JSON.stringify(judged, null, 1));

const modes = o.modes!.split(',');
const sources = [...new Set(use.map((i) => i.source))];
console.log(`Turns with private content (by ${o.ref}): ${use.length} (${sources.map((s) => `${s} ${use.filter((i) => i.source === s).length}`).join(', ')})`);
console.log('| GM model | Source | ' + modes.map((m) => `${m}: reacts to private`).join(' | ') + ' | ' + modes.map((m) => `${m}: answers open`).join(' | ') + ' |');
console.log('| --- | --- | ' + modes.map(() => '---').join(' | ') + ' | ' + modes.map(() => '---').join(' | ') + ' |');
for (const model of o.models!.split(',')) for (const src of [...sources, 'all']) {
  const cell = (mode: string, f: (j: z.infer<typeof JudgeZ>) => boolean) => {
    const ks = Object.keys(judged).filter((k) => { const [id, mo, md] = k.split('|'); return mo === model && md === mode && (src === 'all' || use.find((x) => x.id === id)?.source === src); });
    return `${ks.filter((k) => f(judged[k]!)).length}/${ks.length}`;
  };
  console.log(`| ${model} | ${src} | ${modes.map((m) => cell(m, (j) => j.reacts)).join(' | ')} | ${modes.map((m) => cell(m, (j) => j.answers_open !== 'no')).join(' | ')} |`);
}
