/**
 * Turn desk accuracy (docs/research/ignorance.md, M1): runs the desk prompt on a set of player turns — real human
 * turns first (the owner's chats, PIPPA, Bluemoon) — with several models, cuts with publicView, and reports per source
 * how much is cut, how often desk spans are not found, and how much the models agree (character overlap of the cut).
 *
 *   npx tsx scripts/desk-eval.ts data/human-rp/desk-set.json --models luna,glm53f,or-ds-flash-nr [--out data/human-rp/desk-out.json]
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Config } from '../src/config/config.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { pool } from '../src/bench/runner.ts';
import { DeskZ, publicView, locate, type Desk } from '../src/engine/desk.ts';
import { OWNER_SIZES } from '../src/engine/baseline.ts';

const { values: o, positionals } = parseArgs({ allowPositionals: true, options: { models: { type: 'string', default: 'luna,glm53f,or-ds-flash-nr' }, out: { type: 'string', default: 'data/human-rp/desk-out.json' }, parallel: { type: 'string', default: '6' } } });
interface Item { id: string; source: string; card: string; player: string; last: string; input: string }
const items = JSON.parse(readFileSync(positionals[0]!, 'utf8')) as Item[];
const config = Config.load({});
const llm = config.createClient({ cacheMode: 'auto', cacheDir: 'data/human-rp/cache' });
const prompts = PromptLibrary.load('prompts');
const role = config.role('desk');
const results: Record<string, Record<string, Desk | null>> = existsSync(o.out!) ? JSON.parse(readFileSync(o.out!, 'utf8')) : {};
const models = o.models!.split(',');
const jobs = items.flatMap((it) => models.map((m) => ({ it, m }))).filter((j) => !(results[j.it.id]?.[j.m] !== undefined));
await pool(jobs, Number(o.parallel), async ({ it, m }) => {
  const prompt = prompts.render('gm.desk', { player: it.player, last: it.last, input: it.input, events: '', ...OWNER_SIZES }).text;
  try {
    const r = await llm.chatJSON(config.model(m), { messages: [{ role: 'user', content: prompt }], params: role.params }, DeskZ, { role: 'desk', schemaName: 'desk' });
    (results[it.id] ??= {})[m] = r.data;
  } catch (e) {
    console.error(`${it.id} ${m}: ${(e as Error).message.slice(0, 120)}`);
    (results[it.id] ??= {})[m] = null;
  }
});
writeFileSync(o.out!, JSON.stringify(results, null, 1));

// Characters of the turn that a model cuts (private spans found in the turn).
const cutSet = (it: Item, d: Desk | null | undefined) => {
  const s = new Set<number>();
  for (const span of d?.private ?? []) {
    const r = locate(it.input, span);
    if (r) for (let i = r[0]; i < r[1]; i++) s.add(i);
  }
  return s;
};
const jacc = (a: Set<number>, b: Set<number>) => (a.size + b.size === 0 ? 1 : [...a].filter((x) => b.has(x)).length / new Set([...a, ...b]).size);
const sources = [...new Set(items.map((i) => i.source))];
console.log('| Source | Model | Turns | Turns with a cut | Cut share of text | Spans not found | Said nothing aloud |');
console.log('| --- | --- | --- | --- | --- | --- | --- |');
for (const src of sources) {
  const its = items.filter((i) => i.source === src);
  for (const m of models) {
    const ds = its.map((i) => results[i.id]?.[m]);
    const views = its.map((i, k) => (ds[k] ? publicView(i.input, ds[k]!, { player: i.player, mode: 'remove' }) : undefined));
    const withCut = views.filter((v) => v && v.cut.length).length;
    const share = its.reduce((s, i, k) => s + cutSet(i, ds[k]).size / i.input.length, 0) / its.length;
    const spans = ds.reduce((s, d) => s + (d?.private?.length ?? 0) + (d?.unseen?.length ?? 0), 0);
    const missing = views.reduce((s, v) => s + (v?.unmatched.length ?? 0), 0);
    const silent = ds.filter((d) => d?.spoke === false).length;
    console.log(`| ${src} | ${m} | ${its.length} | ${withCut} | ${(share * 100).toFixed(0)}% | ${missing}/${spans} | ${silent} |`);
  }
}
console.log('\nAgreement on the cut (character overlap, mean over turns):');
for (let a = 0; a < models.length; a++) for (let b = a + 1; b < models.length; b++) {
  const per = sources.map((src) => {
    const its = items.filter((i) => i.source === src);
    const v = its.reduce((s, i) => s + jacc(cutSet(i, results[i.id]?.[models[a]!]), cutSet(i, results[i.id]?.[models[b]!])), 0) / its.length;
    return `${src} ${v.toFixed(2)}`;
  });
  console.log(`${models[a]} vs ${models[b]}: ${per.join(', ')}`);
}
