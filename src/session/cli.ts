/**
 * Plays a scenario world in the terminal with a GM engine; the campaign lives in one SQLite file.
 *
 *   npm run play -- --scenario f2-crestia [--mode gm-v2] [--model glm53f] [--db data/play/f2.sqlite]
 *
 * Type the player's turn ("speech", actions as prose, 'thoughts'). Commands: /swipe, /swipes, /undo,
 * /edit <text>, /plan, /tree, /goto <id prefix>, /canon [list | set <text> | drop <thing>], /help, /quit.
 * Real cards: --dir data/realm/scenarios --scenario rc-marisol; first-contact canon: --mode gm-v2-hc.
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
import { stripFootnote } from '../engine/canon.ts';
import { attachLiveLog } from '../trace/live.ts';
import { openRouterWatch } from '../llm/budget.ts';
import { Game } from './game.ts';

const { values: o } = parseArgs({
  options: {
    scenario: { type: 'string' },
    mode: { type: 'string', default: 'gm-v2' },
    model: { type: 'string', default: process.env.RO_MODEL ?? 'luna' },
    db: { type: 'string' },
    dir: { type: 'string', default: 'scenarios' },
    'log-show': { type: 'string' },
    'log-out': { type: 'string' },
  },
});
const scenario = loadScenarios(o.dir!).find((s) => s.id === o.scenario);
if (!scenario) {
  console.error(`usage: npm run play -- --scenario <id> (known: ${loadScenarios('scenarios').map((s) => s.id).join(', ')})`);
  process.exit(1);
}
const db = o.db ?? `data/play/${scenario.id}.sqlite`;
mkdirSync(dirname(db), { recursive: true });
const store = new SessionStore(db);
const config = engineConfig(Config.load({}), o.model!);
// The full trace of the game; the live log is off here by default (the game owns this terminal): watch it from a
// second terminal with npm run logs -- --follow <trace>, or pass --log-out <file> / --log-show to print it.
const traceFile = db.replace(/\.sqlite$/, '') + '-trace.jsonl';
const tracer = new Tracer(traceFile, undefined, 5000);
const budget = openRouterWatch(config.providers());
void budget?.refresh();
const live = attachLiveLog(tracer, { show: o['log-show'] ?? (o['log-out'] ? undefined : 'off'), out: o['log-out'], ...(budget ? { budget } : {}) });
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
    tracer,
    variant: `play-${Date.now()}`,
    live: true,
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

const short = (id: string) => id.slice(0, 8);
// A minimal terminal look: OOC footnotes dimmed, a status line after each answer (plain text when not a TTY).
const tty = process.stdout.isTTY;
const paint = (code: string, t: string) => (tty ? `\x1b[${code}m${t}\x1b[0m` : t);
const dim = (t: string) => paint('2', t);
const show = (n: SessionNode) => {
  const body = stripFootnote(n.text);
  const footnote = n.text.slice(body.length).trim();
  // Whatever the look-ahead still holds is printed from the saved answer.
  if (!streamed) process.stdout.write(body);
  else process.stdout.write(strip.end());
  if (footnote) process.stdout.write(`\n\n${paint('2;33', footnote)}`);
  const m = n.meta as { mode?: string; costUsd?: number; latencyMs?: number } | undefined;
  const left = budget?.left();
  process.stdout.write(`\n${dim(`── ${n.turn ?? ''} · ${m?.mode ?? ''} · ${o.model} · $${(m?.costUsd ?? 0).toFixed(4)}${left ? ` · left $${left.usd.toFixed(2)}` : ''} · ${((m?.latencyMs ?? 0) / 1000).toFixed(1)}s · ${short(n.id)} ──`)}\n\n`);
  streamed = false;
  strip = new PlanStripper();
};

console.log(`${paint('1', scenario.title)} ${dim(`— ${db} (mode ${store.getMeta('mode') ?? o.mode}, model ${o.model}). /help for commands.`)}`);
console.log(dim(`Trace: ${traceFile} · live log: ${live}. In a second terminal: npm run logs -- --follow ${traceFile}`) + '\n');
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
    else if (line === '/help') console.log('/swipe — another answer · /swipes — list answers · /undo — step back · /edit <text> — change your last turn · /plan — the GM\'s last plan · /tree — branch ends · /goto <id> — jump to a message · /canon — what is settled about the world (/canon set <text>, /canon drop <thing>; or ((canon: …)) in a turn) · /quit');
    else if (line === '/swipe') show(await game.swipe());
    else if (line === '/swipes') {
      const s = game.swipes();
      s.all.forEach((n, i) => console.log(`${i === s.index ? '*' : ' '} ${short(n.id)}  ${n.text.slice(0, 100).replace(/\n/g, ' ')}…`));
    } else if (line === '/undo') console.log(`(back to ${short(game.undo().id)})\n`);
    else if (line.startsWith('/edit ')) show(await game.edit(line.slice(6).trim()));
    else if (line === '/plan') console.log(store.head()?.plan ?? '(no plan written for this answer)');
    else if (line === '/canon' || line === '/canon list') {
      const c = game.canon();
      if (!c.rows.length && !c.user.length) console.log('(nothing settled yet on this branch)');
      for (const r of c.rows) console.log(`${paint('36', r.term)}: ${r.status}${r.confidence === 'low' ? dim(' (unsure)') : ''} — ${r.fact} ${dim(`[${r.at}]`)}`);
      for (const u of c.user) console.log(`${paint('33', 'yours')}: ${u}`);
      console.log();
    } else if (line.startsWith('/canon set ')) {
      game.canonSet(line.slice(11).trim());
      console.log('(settled from your last turn on)\n');
    } else if (line.startsWith('/canon drop ')) {
      game.canonDrop(line.slice(12).trim());
      console.log('(forgotten; the next mention decides it again)\n');
    }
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
