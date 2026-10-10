/**
 * Campaign file tools.
 *   npm run session -- export <campaign.sqlite> [--format md|st] [--plans] [--out file]
 *   npm run session -- info <campaign.sqlite>
 */
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadScenarios, playerOf } from '../bench/scenario.ts';
import { SessionStore } from './store.ts';
import { branchOf, toMarkdown, toSillyTavern } from './export.ts';

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: { format: { type: 'string', default: 'md' }, plans: { type: 'boolean', default: false }, out: { type: 'string' } },
});
const [cmd, file] = positionals;
if (!cmd || !file) {
  console.error('usage: npm run session -- export|info <campaign.sqlite> [--format md|st] [--plans] [--out file]');
  process.exit(1);
}
const store = new SessionStore(file);
const scenario = loadScenarios('scenarios').find((s) => s.id === store.getMeta('scenario'));
const player = scenario ? playerOf(scenario).name : 'Player';
const title = scenario?.title ?? 'Campaign';
if (cmd === 'info') {
  const branch = branchOf(store);
  console.log(`${title} · mode ${store.getMeta('mode') ?? '?'} · ${store.count()} messages, ${store.leaves().length} branch end(s); current branch: ${branch.filter((n) => n.role === 'player').length} turn(s)`);
} else if (cmd === 'export') {
  const nodes = branchOf(store);
  const text = o.format === 'st' ? toSillyTavern(nodes, { player, character: title }) : toMarkdown(nodes, { title, player, plans: o.plans });
  if (o.out) writeFileSync(o.out, text);
  else process.stdout.write(text);
} else {
  console.error(`unknown command ${cmd}`);
  process.exit(1);
}
store.close();
