/**
 * Plays a scenario world in the terminal with a GM engine; the campaign lives in one SQLite file.
 *
 *   npm run play -- --scenario f2-crestia [--mode gm-v2] [--model glm53f] [--db data/play/f2.sqlite]
 *
 * Type the player's turn ("speech", actions as prose, 'thoughts'). Commands: /swipe, /swipes, /undo,
 * /edit <text>, /plan, /tree, /goto <id prefix>, /help, /quit.
 */
import { createInterface } from 'node:readline';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { Config } from '../config/config.ts';
import { PromptLibrary } from '../prompts/library.ts';
import { loadScenarios } from '../bench/scenario.ts';
import { engineConfig } from '../bench/runner.ts';
import { Tracer } from '../trace/trace.ts';
import '../engine/baseline.ts';
import { PlanStripper } from '../server/compat.ts';
import { SessionStore, type SessionNode } from './store.ts';
import { Game } from './game.ts';

const { values: o } = parseArgs({
  options: {
    scenario: { type: 'string' },
    mode: { type: 'string', default: 'gm-v2' },
    model: { type: 'string', default: process.env.RO_MODEL ?? 'luna' },
    db: { type: 'string' },
  },
});
const scenario = loadScenarios('scenarios').find((s) => s.id === o.scenario);
if (!scenario) {
  console.error(`usage: npm run play -- --scenario <id> (known: ${loadScenarios('scenarios').map((s) => s.id).join(', ')})`);
  process.exit(1);
}
const db = o.db ?? `data/play/${scenario.id}.sqlite`;
mkdirSync(dirname(db), { recursive: true });
const store = new SessionStore(db);
const config = engineConfig(Config.load({}), o.model!);
let streamed = false;
let strip = new PlanStripper();
const game = new Game({
  store,
  scenario,
  mode: store.getMeta('mode') ?? o.mode!,
  ctx: {
    llm: config.createClient({ cacheMode: 'off' }),
    config,
    prompts: PromptLibrary.load('prompts'),
    tracer: new Tracer(db.replace(/\.sqlite$/, '') + '-trace.jsonl'),
    variant: `play-${Date.now()}`,
    // The plan stays hidden while the answer streams.
    onDelta: (d) => {
      if (d.reset) strip.reset();
      const t = d.content ? strip.push(d.content) : '';
      if (t) {
        streamed = true;
        process.stdout.write(t);
      }
    },
  },
});

const show = (n: SessionNode) => {
  // Whatever the look-ahead still holds is printed from the saved answer.
  if (!streamed) process.stdout.write(n.text);
  else process.stdout.write(strip.end());
  process.stdout.write('\n\n');
  streamed = false;
  strip = new PlanStripper();
};
const short = (id: string) => id.slice(0, 8);

console.log(`${scenario.title} — ${db} (mode ${store.getMeta('mode') ?? o.mode}, model ${o.model}). /help for commands.\n`);
for (const n of game.current().length ? game.current() : [await game.open()]) console.log(n.role === 'player' ? `> ${n.text}\n` : `${n.text}\n`);

const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: '> ' });
rl.prompt();
for await (const raw of rl) {
  const line = raw.trim();
  if (!line) {
    rl.prompt();
    continue;
  }
  try {
    if (line === '/quit' || line === '/exit') break;
    else if (line === '/help') console.log('/swipe — another answer · /swipes — list answers · /undo — step back · /edit <text> — change your last turn · /plan — the GM\'s last plan · /tree — branch ends · /goto <id> — jump to a message · /quit');
    else if (line === '/swipe') show(await game.swipe());
    else if (line === '/swipes') {
      const s = game.swipes();
      s.all.forEach((n, i) => console.log(`${i === s.index ? '*' : ' '} ${short(n.id)}  ${n.text.slice(0, 100).replace(/\n/g, ' ')}…`));
    } else if (line === '/undo') console.log(`(back to ${short(game.undo().id)})\n`);
    else if (line.startsWith('/edit ')) show(await game.edit(line.slice(6).trim()));
    else if (line === '/plan') console.log(store.head()?.plan ?? '(no plan written for this answer)');
    else if (line === '/tree') for (const n of store.leaves()) console.log(`${short(n.id)}  ${n.turn ?? 'start'}  ${n.text.slice(0, 80).replace(/\n/g, ' ')}…`);
    else if (line.startsWith('/goto ')) {
      const prefix = line.slice(6).trim();
      const hit = store.leaves().concat(game.current()).find((n) => n.id.startsWith(prefix));
      if (!hit) console.log('no such message');
      else console.log(`${game.select(hit.id).text}\n`);
    } else if (line.startsWith('/')) console.log('unknown command, /help');
    else show(await game.say(line));
  } catch (e) {
    console.log(`(${(e as Error).message})\n`);
  }
  rl.prompt();
}
rl.close();
store.close();
