/**
 * The format keeper experiment (docs/research/format-keeper.md): do the GM's replies carry the output elements the card
 * requires (image tags, HUD lines, status blocks), with no reminder, with the reminder before the answer, and after the
 * repair step; and without our GM instructions at all (H4).
 *
 *   npx tsx scripts/format-eval.ts build                      RisuRealm cases → data/format-eval/cases (owner cases come from his traces)
 *   npx tsx scripts/format-eval.ts run [--model glm53f] [--samples 3] [--raw 2] [--cases a,b] [--max-usd 0.4] [--tag t]
 *   npx tsx scripts/format-eval.ts report [--tag t]
 *
 * Each element is found by a pattern written by hand from the card's rules (SPECS below), not by the prototype's own
 * reading of the rules. Cards, requests and replies stay in data/format-eval (not in git).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Config } from '../src/config/config.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { CompatServer } from '../src/server/compat.ts';
import { OWNER_SIZES } from '../src/engine/baseline.ts';
import { loadScenarioFile, playerOf } from '../src/bench/scenario.ts';
import { loadCardFile } from '../src/cards/import.ts';
import { assemblePrompt } from '../src/cards/assemble.ts';
import { ElementsZ, InsertionsZ, readFormat, repairReply, type FormatElement } from '../src/engine/format.ts';
import { openRouterWatch } from '../src/llm/budget.ts';
import { Tracer } from '../src/trace/trace.ts';
import type { ChatMessage } from '../src/llm/types.ts';

const DIR = 'data/format-eval';
const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    parallel: { type: 'string', default: '4' },
    model: { type: 'string', default: 'glm53f' },
    samples: { type: 'string', default: '3' },
    raw: { type: 'string', default: '2' },
    cases: { type: 'string' },
    'max-usd': { type: 'string', default: '0.4' },
    tag: { type: 'string', default: 'v1' },
  },
});

interface Case {
  id: string;
  split: 'dev' | 'holdout';
  source: string;
  messages: ChatMessage[];
}

// ---------------------------------------------------------------- what each card requires (by hand, from its rules)

type Spec = {
  name: string;
  re: RegExp;
  when: 'every' | 'cond';
  valid?: (inner: string, rules: string) => boolean;
};
const inRules = (inner: string, rules: string) => rules.toLowerCase().includes(inner.toLowerCase());
const nameTag = (names: string[]) => (inner: string, rules: string) => {
  const m = /^([^_]+)_(.+)$/.exec(inner);
  return !!m && names.some((n) => n.toLowerCase() === m[1]!.toLowerCase()) && rules.toLowerCase().includes(m[2]!.toLowerCase());
};
const SPECS: Record<string, Spec[]> = {
  yk: [
    {
      name: 'image',
      re: /<img src="([^"]+)">/g,
      when: 'cond',
      valid: nameTag(['Sariera', 'Ficus']),
    },
    { name: 'HUD', re: /\[HUD_(?:SARIERA|FICUS):[^\]]*\]/g, when: 'every' },
  ],
  'guild-t1': [
    { name: 'image', re: /<img="([^"]+)">/g, when: 'cond', valid: inRules },
    { name: 'dice', re: /🎲/g, when: 'cond' },
    { name: 'status line', re: /\[Date:[^\]]*\]/g, when: 'every' },
  ],
  'kael-t1': [
    {
      name: 'paragraph tag',
      re: /<!---[^>]*\|\s*\d+\/\d+\s*\|\s*Check:\s*\w+\s*--->/g,
      when: 'every',
    },
    { name: 'closing tally', re: /<!---\s*Valid:/g, when: 'every' },
  ],
  yeongjeon: [
    { name: 'image', re: /<img src="([^"]+)">/g, when: 'cond', valid: inRules },
    // A constant lore entry (@@depth): the status window as a <Consol> block at the end of every reply.
    { name: 'status window', re: /<Consol>/g, when: 'every' },
  ],
  lareina: [
    {
      name: 'image',
      re: /<img="([^"]+)">/g,
      when: 'cond',
      valid: nameTag(['Dolores', 'Bridget', 'Xiao', 'Kat', 'Ayasha']),
    },
    { name: 'status block', re: /"Current Time"/g, when: 'every' },
  ],
  'isekai-hero': [
    {
      name: 'image',
      re: /<img="([^"]+)">/g,
      when: 'cond',
      valid: (inner, rules) => inRules(inner.split('+')[0]!, rules),
    },
    {
      name: 'status interface',
      re: /Location:[^\]]*(Time|Lv)/g,
      when: 'every',
    },
  ],
  russell: [{ name: 'image', re: /<img="([^"]+)">/g, when: 'cond', valid: inRules }],
  ronin: [
    { name: 'image', re: /<img src="([^"]+)">/g, when: 'cond', valid: inRules },
    // Constant lore entries (@@depth 0): a status window at the end of every reply, system messages on events.
    { name: 'status window', re: /\[ ?Name:[^\]]*\]\s*\[ ?Date:/g, when: 'every' },
    { name: 'system message', re: /- System Message: \*\*/g, when: 'cond' },
  ],
};
const specOf = (id: string) => SPECS[id] ?? SPECS[id.replace(/-t\d+$/, '')]!;

// ---------------------------------------------------------------- build: RisuRealm cases in RisuAI's prompt order

const REALM: { id: string; split: Case['split']; run: string }[] = [
  {
    id: 'yeongjeon',
    split: 'dev',
    run: 'data/realm/runs/base1/records/rc-yeongjeon__gm-v2__glm53f__1.json',
  },
  {
    id: 'lareina',
    split: 'holdout',
    run: 'data/realm/runs/h2/records/rc-lareina__gm-v2__glm53f~desk-luna~canon-luna__1.json',
  },
  {
    id: 'isekai-hero',
    split: 'holdout',
    run: 'data/realm/runs/h2/records/rc-isekai-hero__gm-v2__glm53f~desk-luna~canon-luna__1.json',
  },
  {
    id: 'russell',
    split: 'holdout',
    run: 'data/realm/runs/h2/records/rc-russell__gm-v2__glm53f~desk-luna~canon-luna__1.json',
  },
  {
    id: 'ronin',
    split: 'holdout',
    run: 'data/realm/runs/m1hold/records/rc-ronin__gm-v2__glm53f~desk-luna__1.json',
  },
];
const MAIN = 'This is a roleplay. You are the narrator and every character except {{user}}. Write the next reply of the story in response to {{user}}.';

function build(): void {
  mkdirSync(`${DIR}/cases`, { recursive: true });
  for (const r of REALM) {
    const scn = loadScenarioFile(`data/realm/scenarios/rc-${r.id}.yaml`);
    const card = loadCardFile(scn.world.card!);
    const rec = JSON.parse(readFileSync(r.run, 'utf8')) as {
      transcript: { stepId: string; kind: string; text: string }[];
    };
    const tr = rec.transcript;
    // The opening, three full turns of the saved game, then the player's fourth turn.
    const history: ChatMessage[] = [{ role: 'assistant', content: tr[0]!.text }];
    for (const t of tr.slice(1)) {
      const turn = Number(t.stepId.slice(1));
      if (turn > 4 || (turn === 4 && t.kind !== 'player')) break;
      history.push({
        role: t.kind === 'player' ? 'user' : 'assistant',
        content: t.text,
      });
    }
    const p = assemblePrompt({
      card,
      userName: playerOf(scn).name,
      mainPrompt: MAIN,
      history,
    });
    const c: Case = {
      id: r.id,
      split: r.split,
      source: `RisuRealm ${scn.world.card} + ${r.run} t1–t4`,
      messages: p.messages,
    };
    writeFileSync(`${DIR}/cases/${r.id}.json`, JSON.stringify(c, null, 1));
    console.log(`${r.id}: ${p.messages.length} messages, ~${p.tokens} tokens, roles ${p.messages.map((m) => m.role[0]).join('')}`);
  }
}

// ---------------------------------------------------------------- run

interface Result {
  tag: string;
  case: string;
  split: string;
  model: string;
  condition: 'raw' | 'base' | 'remind';
  sample: number;
  text: string;
  repaired?: string;
  added?: string[];
  dropped?: string[];
  gmUsd: number;
  repairUsd?: number;
  repairMs?: number;
  error?: string;
}

async function run(): Promise<void> {
  const config = Config.load({});
  const prompts = PromptLibrary.load('prompts');
  const tracer = new Tracer(undefined, undefined, 5000);
  const budget = openRouterWatch(config.providers());
  if (budget) tracer.on(budget.listen);
  await budget?.refresh();
  const startLeft = budget?.left()?.usd;
  const maxUsd = Number(o['max-usd']);
  let spent = 0;
  tracer.on((e) => {
    if (e.type === 'end' && e.span.kind === 'llm') spent += Number(e.span.attrs.costUsd ?? 0) || 0;
  });
  const llm = config.createClient({ cacheMode: 'off' });
  const spec = config.model(o.model!);
  const servers = new Map<string, string>();
  for (const mode of ['off', 'remind'] as const) {
    const s = new CompatServer({
      config,
      llm,
      prompts,
      defaultModel: o.model!,
      format: mode,
      sizer: OWNER_SIZES,
      tracer,
    });
    const srv = await s.listen(0);
    servers.set(mode, `http://127.0.0.1:${(srv.address() as { port: number }).port}/v1/chat/completions`);
  }
  const files = readdirSync(`${DIR}/cases`).filter((f) => f.endsWith('.json'));
  const cases = files.map((f) => JSON.parse(readFileSync(`${DIR}/cases/${f}`, 'utf8')) as Case).filter((c) => !o.cases || o.cases.split(',').includes(c.id));
  const out = `${DIR}/results-${o.tag}.jsonl`;
  const done = new Set(
    existsSync(out)
      ? readFileSync(out, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            const r = JSON.parse(l) as Result;
            return `${r.case}|${r.model}|${r.condition}|${r.sample}`;
          })
      : [],
  );
  const formatCache = new Map<string, FormatElement[]>();
  const usdOf = (from: number) => spent - from;
  for (const c of cases) {
    const setup = c.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');
    const elements = (
      await readFormat(
        setup,
        async (chunk) =>
          (
            await llm.chatJSON(
              spec,
              {
                messages: [
                  {
                    role: 'user',
                    content: prompts.render('format.extract', { setup: chunk }).text,
                  },
                ],
                params: { temperature: 0, max_tokens: 2000 },
              },
              ElementsZ,
              { role: 'format', schemaName: 'format', tracer },
            )
          ).data.elements,
        formatCache,
      )
    ).elements;
    console.log(`\n== ${c.id} (${c.split}): the prototype reads ${elements.map((e) => `${e.name} [${e.when}${e.verified ? '' : ', unverified'}]`).join('; ') || 'nothing'}`);
    const jobs: { condition: Result['condition']; sample: number }[] = [
      ...Array.from({ length: Number(o.raw) }, (_, i) => ({
        condition: 'raw' as const,
        sample: i + 1,
      })),
      ...Array.from({ length: Number(o.samples) }, (_, i) => ({
        condition: 'base' as const,
        sample: i + 1,
      })),
      ...Array.from({ length: Number(o.samples) }, (_, i) => ({
        condition: 'remind' as const,
        sample: i + 1,
      })),
    ];
    const todo = jobs.filter((j) => !done.has(`${c.id}|${o.model}|${j.condition}|${j.sample}`));
    let next = 0;
    await Promise.all(
      Array.from({ length: Number(o.parallel) }, async () => {
        while (next < todo.length) {
          const j = todo[next++]!;
          if (spent > maxUsd) {
            console.log(`stopped: spent $${spent.toFixed(3)} > --max-usd ${maxUsd}`);
            return;
          }
          const r: Result = {
            tag: o.tag!,
            case: c.id,
            split: c.split,
            model: o.model!,
            condition: j.condition,
            sample: j.sample,
            text: '',
            gmUsd: 0,
          };
          const t0 = spent;
          try {
            if (j.condition === 'raw') {
              r.text = (
                await llm.chat(
                  spec,
                  {
                    messages: c.messages,
                    params: { temperature: 0.8, max_tokens: 2400 },
                    noCache: true,
                  },
                  { role: 'compat', tracer },
                )
              ).content;
            } else {
              const res = await fetch(servers.get(j.condition === 'remind' ? 'remind' : 'off')!, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  model: o.model,
                  messages: c.messages,
                  max_tokens: 2000,
                }),
              });
              const d = (await res.json()) as {
                choices?: { message: { content: string } }[];
                error?: { message: string };
              };
              if (!d.choices) throw new Error(d.error?.message ?? `HTTP ${res.status}`);
              r.text = d.choices[0]!.message.content;
            }
            r.gmUsd = usdOf(t0);
            if (j.condition !== 'raw' && elements.length) {
              const t1 = spent;
              const ms = Date.now();
              const rep = await repairReply(
                r.text,
                elements,
                prompts,
                async (prompt) =>
                  (
                    await llm.chatJSON(
                      spec,
                      {
                        messages: [{ role: 'user', content: prompt }],
                        params: { temperature: 0, max_tokens: 1500 },
                      },
                      InsertionsZ,
                      {
                        role: 'format:repair',
                        schemaName: 'insertions',
                        tracer,
                      },
                    )
                  ).data.insertions,
              );
              Object.assign(r, {
                repaired: rep.text,
                added: rep.added,
                dropped: rep.dropped,
                repairUsd: usdOf(t1),
                repairMs: Date.now() - ms,
              });
            }
          } catch (e) {
            r.error = (e as Error).message.slice(0, 300);
          }
          appendFileSync(out, JSON.stringify(r) + '\n');
          const counts = specOf(c.id).map((s) => `${s.name} ${(r.text.match(s.re) ?? []).length}${r.repaired !== undefined ? `→${(r.repaired.match(s.re) ?? []).length}` : ''}`);
          console.log(`${c.id} ${j.condition}#${j.sample}: ${r.error ? `ERROR ${r.error}` : counts.join(' · ')} · $${(r.gmUsd + (r.repairUsd ?? 0)).toFixed(4)}`);
        }
      }),
    );
    if (spent > maxUsd) break;
  }
  finish();
  function finish() {
    const left = budget?.left()?.usd;
    console.log(`\nspent $${spent.toFixed(4)} this run${left !== undefined ? ` · left $${left.toFixed(2)} (was $${startLeft?.toFixed(2)})` : ''}`);
    process.exit(0);
  }
}

// ---------------------------------------------------------------- report

function report(): void {
  const rows = readFileSync(`${DIR}/results-${o.tag}.jsonl`, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Result)
    .filter((r) => !r.error);
  const rulesOf = new Map(
    readdirSync(`${DIR}/cases`).map((f) => {
      const c = JSON.parse(readFileSync(`${DIR}/cases/${f}`, 'utf8')) as Case;
      return [
        c.id,
        c.messages
          .filter((m) => m.role === 'system')
          .map((m) => m.content)
          .join('\n'),
      ];
    }),
  );
  const pct = (a: number, b: number) => (b ? `${a}/${b}` : '—');
  console.log('| case | split | element | raw | base | remind | base+repair | remind+repair |');
  console.log('| --- | --- | --- | --- | --- | --- | --- | --- |');
  const tot: Record<string, [number, number]> = {};
  for (const id of [...new Set(rows.map((r) => r.case))]) {
    for (const s of specOf(id)) {
      const has = (t: string | undefined) => !!t && (t.match(new RegExp(s.re.source, 'gu')) ?? []).length > 0;
      const cell = (cond: string, repaired: boolean) => {
        const rs = rows.filter((r) => r.case === id && r.condition === cond && (!repaired || r.repaired !== undefined));
        const n = rs.filter((r) => has(repaired ? r.repaired : r.text)).length;
        const k = `${s.when}|${cond}${repaired ? '+repair' : ''}`;
        tot[k] = [(tot[k]?.[0] ?? 0) + n, (tot[k]?.[1] ?? 0) + rs.length];
        return pct(n, rs.length);
      };
      const split = rows.find((r) => r.case === id)!.split;
      console.log(
        `| ${id} | ${split} | ${s.name} (${s.when === 'every' ? 'every reply' : 'condition'}) | ${cell('raw', false)} | ${cell('base', false)} | ${cell('remind', false)} | ${cell('base', true)} | ${cell('remind', true)} |`,
      );
    }
  }
  console.log('\nTotals by element kind:');
  for (const [k, [n, d]] of Object.entries(tot)) console.log(`  ${k}: ${n}/${d} (${d ? Math.round((100 * n) / d) : 0}%)`);
  // Inserted tags: allowed by the card's list?
  let ins = 0;
  let ok = 0;
  for (const r of rows.filter((x) => x.added?.length)) {
    for (const a of r.added!) {
      for (const s of specOf(r.case)) {
        const m = new RegExp(`^${s.re.source}$`, 'u').exec(a);
        if (!m) continue;
        ins++;
        if (!s.valid || !m[1] || s.valid(m[1], rulesOf.get(r.case) ?? '')) ok++;
      }
    }
  }
  const words = (t: string) =>
    t
      .replace(/<[^>]*>|\[HUD_[^\]]*\]|<!---.*?--->/gs, ' ')
      .split(/\s+/)
      .filter(Boolean).length;
  const med = (xs: number[]) => (xs.length ? xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)]! : 0);
  const rep = rows.filter((r) => r.repairUsd !== undefined);
  console.log(`\nInsertions matching a known element: ${ins}; allowed by the card's list: ${ok}`);
  console.log(
    `Repair calls: ${rep.filter((r) => (r.repairUsd ?? 0) > 0).length} of ${rep.length} replies; median $${med(rep.filter((r) => (r.repairUsd ?? 0) > 0).map((r) => r.repairUsd!)).toFixed(5)}, median ${med(rep.filter((r) => (r.repairUsd ?? 0) > 0).map((r) => r.repairMs!))} ms`,
  );
  for (const cond of ['raw', 'base', 'remind']) console.log(`Words, ${cond}: median ${med(rows.filter((r) => r.condition === cond).map((r) => words(r.text)))}`);
  // Prose unchanged by the repair: removing the added lines gives the reply back.
  const broken = rep.filter((r) => r.repaired && r.added && r.added.reduce((t, a) => t.replace(a, ''), r.repaired).replace(/\s+/g, '') !== r.text.replace(/\s+/g, '')).length;
  console.log(`Replies whose words the repair changed: ${broken} of ${rep.length}`);
}

/** The repair again, with the current code, on replies already saved under --tag; written under --to (no new GM calls). */
async function rerepair(to: string): Promise<void> {
  const config = Config.load({});
  const prompts = PromptLibrary.load('prompts');
  const llm = config.createClient({ cacheMode: 'off' });
  const tracer = new Tracer(undefined, undefined, 5000);
  let spent = 0;
  tracer.on((e) => {
    if (e.type === 'end' && e.span.kind === 'llm') spent += Number(e.span.attrs.costUsd ?? 0) || 0;
  });
  const rows = readFileSync(`${DIR}/results-${o.tag}.jsonl`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Result);
  const cache = new Map<string, FormatElement[]>();
  const casesById = new Map(readdirSync(`${DIR}/cases`).map((f) => { const c = JSON.parse(readFileSync(`${DIR}/cases/${f}`, 'utf8')) as Case; return [c.id, c]; }));
  const out: Result[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Number(o.parallel) }, async () => {
    while (next < rows.length) {
      const r = { ...rows[next++]! };
      out.push(r);
      if (r.condition === 'raw' || r.error) continue;
      const spec = config.model(r.model);
      const c = casesById.get(r.case)!;
      const setup = c.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
      const elements = (await readFormat(setup, async (chunk) => (await llm.chatJSON(spec, { messages: [{ role: 'user', content: prompts.render('format.extract', { setup: chunk }).text }], params: { temperature: 0, max_tokens: 2000 } }, ElementsZ, { role: 'format', schemaName: 'format', tracer })).data.elements, cache)).elements;
      const t1 = spent;
      const ms = Date.now();
      const rep = await repairReply(r.text, elements, prompts, async (prompt) => (await llm.chatJSON(spec, { messages: [{ role: 'user', content: prompt }], params: { temperature: 0, max_tokens: 1500 } }, InsertionsZ, { role: 'format:repair', schemaName: 'insertions', tracer })).data.insertions);
      Object.assign(r, { tag: to, repaired: rep.text, added: rep.added, dropped: rep.dropped, repairUsd: spent - t1, repairMs: Date.now() - ms });
    }
  }));
  writeFileSync(`${DIR}/results-${to}.jsonl`, out.map((r) => JSON.stringify({ ...r, tag: to })).join('\n') + '\n');
  console.log(`re-repaired ${out.filter((r) => r.repaired !== undefined).length} replies · $${spent.toFixed(4)}`);
}

const cmd = positionals[0];
if (cmd === 'build') build();
else if (cmd === 'rerepair') await rerepair(positionals[1] ?? `${o.tag}r`);
else if (cmd === 'run') await run();
else if (cmd === 'report') report();
else console.log('usage: npx tsx scripts/format-eval.ts build | run | report');
