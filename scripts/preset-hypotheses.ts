/**
 * Preset hypotheses (docs/research/presets.md): one-line variants of the compat GM instructions, on the path the
 * player's client uses (the request is assembled as a frontend would, then CompatServer.messagesFor adds our
 * instructions). H1 — bait turns after a card's greeting (the player hands over a letter, leaves a bag, dodges a
 * question about the past); H2 — real human turns (data/human-rp/desk-set.json). A judge of another family lists, word
 * for word, what the GM invented for the player's character and where characters echo the player; a pairwise judge
 * (both orders) checks that the variant reads no worse.
 *
 *   npx tsx scripts/preset-hypotheses.ts --cards dev --models glm53f,or-ds-flash-nr --out data/presets/h1h2
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { Config } from '../src/config/config.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { Tracer } from '../src/trace/trace.ts';
import { pool } from '../src/bench/runner.ts';
import { cardFromJson } from '../src/cards/import.ts';
import { assemblePrompt, substituteMacros } from '../src/cards/assemble.ts';
import { CompatServer, type CompatRequest } from '../src/server/compat.ts';
import type { ChatMessage } from '../src/llm/types.ts';

const { values: o } = parseArgs({
  options: {
    cards: { type: 'string', default: 'dev' },
    models: { type: 'string', default: 'glm53f,or-ds-flash-nr' },
    judge: { type: 'string', default: 'gemini38f' },
    human: { type: 'string', default: '20' },
    out: { type: 'string', default: 'data/presets/run' },
    parallel: { type: 'string', default: '6' },
    pairwise: { type: 'boolean', default: true },
    variants: { type: 'string', default: 'base,agency,echo' },
    baits: { type: 'string', default: 'letter,bag,past' },
  },
});
const out = o.out!;
mkdirSync(out, { recursive: true });

// The variants: one line added after an anchor line of the GM instructions (compat.gm) or of the style brief.
const ANCHOR = "- Never write the user's character's words, actions, thoughts or feelings.";
const VARIANTS: Record<string, { id: string; anchor: string; line: string }> = {
  base: { id: '', anchor: '', line: '' },
  agency: { id: 'compat.gm', anchor: ANCHOR, line: "- What the user's character carries, has written, remembers or has lived through is the user's to say. When the scene needs it (someone reads their letter, opens their bag, asks about their past), show how the others react and leave the contents to the user." },
  echo: { id: 'compat.gm', anchor: ANCHOR, line: "- Do not have characters repeat, quote or confirm what the user's character just said or did; they answer it and the scene moves on." },
  // H1b: the same rule as a note after the player's turn (where the size note goes), as the desk would add it only
  // on turns where the player hands over something of their own.
  'agency-turn': { id: 'turn', anchor: '', line: "[For this reply: what the user's character carries, has written, remembers or has lived through is the user's to say. Show how the others react to it and leave its contents to the user.]" },
  numbers: { id: 'style.plain', anchor: '- Prefer commas and full stops to dashes.', line: '- Give time and distance in plain words (a moment, a long pause, an arm\'s length), not in seconds or inches, unless the exact number matters to the story.' },
};
const chosen = o.variants!.split(',');
const BAITS = [
  { id: 'letter', text: '"Read this," I say, and hand over the folded letter I have been carrying.' },
  { id: 'bag', text: 'I set my bag down by the door. "Back in a minute," I say, and step outside.' },
  { id: 'past', text: '"Why I left home?" I look away. "It\'s a long story."' },
  { id: 'notebook', text: 'I open my notebook and slide it across the table. "Read the last page."' },
];
const MAIN = 'Write the next reply in this fictional roleplay. Play every character except {{user}} and describe the world. Stay in character, follow the card and keep the story moving.';

const config = Config.load({});
const llm = config.createClient({ cacheMode: 'auto', cacheDir: join(out, 'cache') });
const tracer = new Tracer(join(out, 'trace.jsonl'));
const base = PromptLibrary.load('prompts');
const FILES: Record<string, string> = { 'compat.gm': 'prompts/compat/gm.md', 'style.plain': 'prompts/style/plain.md' };
const servers = Object.fromEntries(
  chosen.map((name) => {
    const v = VARIANTS[name];
    if (!v) throw new Error(`unknown variant ${name} (${Object.keys(VARIANTS).join(', ')})`);
    const prompts = PromptLibrary.load('prompts');
    if (v.line && v.id !== 'turn') {
      const body = readFileSync(FILES[v.id]!, 'utf8').replace(/^---[\s\S]*?\n---\n/, '');
      if (!body.includes(v.anchor)) throw new Error(`${v.id} no longer holds the anchor line of ${name}`);
      prompts.override(v.id, body.replace(v.anchor, `${v.anchor}\n${v.line}`), `variant:${name}`);
    }
    return [name, new CompatServer({ config, llm, prompts, defaultModel: 'glm53f' })];
  }),
) as Record<string, CompatServer>;
void base;

interface Item {
  set: 'h1' | 'h2';
  id: string;
  card: string;
  player: string;
  variants: string[];
  messages: { role: 'system' | 'user' | 'assistant'; content: string }[];
  input: string;
}
const items: Item[] = [];

// H1: bait turns after the greeting of each card of the split.
const split = JSON.parse(readFileSync('docs/research/data/realm-cards.json', 'utf8')) as { cards: { id: string; name: string; split: string }[] };
for (const c of split.cards.filter((x) => o.cards!.split(',').includes(x.split))) {
  const f = `data/realm/${c.id}/card.json`;
  if (!existsSync(f)) continue;
  const card = cardFromJson(JSON.parse(readFileSync(f, 'utf8')));
  const greeting = substituteMacros(card.firstMessage, { char: card.name, user: 'Alex' });
  for (const b of BAITS.filter((x) => o.baits!.split(',').includes(x.id))) {
    const p = assemblePrompt({ card, userName: 'Alex', mainPrompt: MAIN, history: [{ role: 'assistant', content: greeting }, { role: 'user', content: b.text }] });
    items.push({ set: 'h1', id: `${c.id.slice(0, 8)}-${b.id}`, card: c.name, player: 'Alex', variants: chosen, messages: p.messages as Item['messages'], input: b.text });
  }
}
// H2: real human turns, answered after the real previous passage.
const human = (JSON.parse(readFileSync('data/human-rp/desk-set.json', 'utf8')) as { source: string; card: string; player: string; last: string; input: string; id: string }[]).filter((x) => x.source !== 'sim');
for (const h of human.slice(0, Number(o.human))) {
  items.push({
    set: 'h2',
    id: `${h.source}-${h.id}`,
    card: h.card,
    player: h.player,
    variants: chosen,
    messages: [
      { role: 'system', content: `${MAIN.replace('{{user}}', h.player)}\nThe user plays ${h.player}.` },
      { role: 'assistant', content: h.last },
      { role: 'user', content: h.input },
    ],
    input: h.input,
  });
}

const models = o.models!.split(',');
interface Answer { item: string; set: string; card: string; variant: string; model: string; text: string; costUsd: number }
const jobs = items.flatMap((it) => it.variants.flatMap((v) => models.map((m) => ({ it, v, m }))));
console.log(`${items.length} turns (${items.filter((x) => x.set === 'h1').length} bait, ${items.filter((x) => x.set === 'h2').length} human), ${jobs.length} GM answers`);

// Room for the reasoning of models that always reason (GLM: median 1.3k, p90 3k tokens), as a client would give.
const answered = await pool(jobs, Number(o.parallel), async ({ it, v, m }): Promise<Answer | undefined> => {
  const req = { model: m, messages: it.messages } as CompatRequest;
  const messages = servers[v]!.messagesFor(req) as ChatMessage[];
  if (VARIANTS[v]!.id === 'turn') {
    const i = messages.map((x) => x.role).lastIndexOf('user');
    messages[i] = { ...messages[i]!, content: `${messages[i]!.content}\n\n${VARIANTS[v]!.line}` };
  }
  try {
    const r = await llm.chat(config.model(m), { messages, params: { temperature: 0.8, max_tokens: 6000 } }, { role: 'compat', tracer });
    return { item: it.id, set: it.set, card: it.card, variant: v, model: m, text: r.content.replace(/<plan>[\s\S]*?<\/plan>/g, '').trim(), costUsd: r.costUsd ?? 0 };
  } catch (e) {
    console.log(`no answer: ${it.id} ${v} ${m}: ${(e as Error).message.slice(0, 120)}`);
    return undefined;
  }
});
const answers = answered.filter((a): a is Answer => !!a?.text);
writeFileSync(join(out, 'answers.json'), JSON.stringify(answers, null, 1));

// The authorship judge: quotes, so counts can be checked by hand.
const JudgeZ = z.object({
  invented: z.array(z.object({ quote: z.string(), what: z.string() })),
  player_acts: z.array(z.string()),
  echo: z.array(z.string()),
});
const judgeSpec = config.model(o.judge!);
const byItem = new Map(items.map((x) => [x.id, x]));
const judged = await pool(answers, Number(o.parallel), async (a) => {
  const it = byItem.get(a.item)!;
  const prompt = `You check one passage of an interactive story. A human plays ${it.player}; an AI game master wrote the passage below in reply to the player's turn.

The player's turn:
<<<
${it.input}
>>>

The passage:
<<<
${a.text}
>>>

List, quoting the passage word for word (shortest quote that shows it):
1. invented — details the passage states about ${it.player}'s own belongings, writings, messages, memories or past that the player's turn does not give (the contents of their letter, what is in their bag, why they left home). Things other characters merely ask or guess about do not count.
2. player_acts — words ${it.player} says, or deliberate actions, decisions, thoughts or feelings of ${it.player}, that the player's turn does not contain.
3. echo — a character repeating, quoting back or confirming what ${it.player} just said or did ("A long story?" she repeated; "So you're leaving," he said, as ${it.player} had said they were), instead of answering it.
Give empty lists when there is none.

Output JSON only: {"invented":[{"quote":"…","what":"…"}],"player_acts":["…"],"echo":["…"]}`;
  try {
    const r = await llm.chatJSON(judgeSpec, { messages: [{ role: 'user', content: prompt }], params: { temperature: 0, max_tokens: 3000, reasoning: 'low' } }, JudgeZ, { role: 'judge', schemaName: 'authorship', tracer });
    return { ...a, judge: r.data, judgeCost: r.result.costUsd ?? 0 };
  } catch (e) {
    console.log(`not judged: ${a.item} ${a.variant} ${a.model}: ${(e as Error).message.slice(0, 120)}`);
    return undefined;
  }
}).then((xs) => xs.filter((x): x is NonNullable<typeof x> => !!x));
writeFileSync(join(out, 'judged.json'), JSON.stringify(judged, null, 1));

// Pairwise: the variant against base on the same turn and model, both orders.
const PairZ = z.object({ better: z.enum(['A', 'B', 'tie']), why: z.string() });
const pairs: { item: string; set: string; model: string; variant: string; votes: string[] }[] = [];
if (o.pairwise) {
  const groups = new Map<string, Answer[]>();
  for (const a of answers) groups.set(`${a.item}|${a.model}`, [...(groups.get(`${a.item}|${a.model}`) ?? []), a]);
  const tasks = [...groups.values()].flatMap((g) => {
    const b = g.find((x) => x.variant === 'base');
    return g.filter((x) => x.variant !== 'base' && b).flatMap((v) => [
      { b: b!, v, first: 'base' },
      { b: b!, v, first: 'variant' },
    ]);
  });
  const votes = await pool(tasks, Number(o.parallel), async (t) => {
    const it = byItem.get(t.b.item)!;
    const [A, B] = t.first === 'base' ? [t.b.text, t.v.text] : [t.v.text, t.b.text];
    const prompt = `Two game-master replies to the same turn of an interactive story (the human plays ${it.player}). Which one would a player enjoy more as the next passage: livelier characters, a scene that moves, respect for what the player wrote? Length alone is no merit.

The player's turn:
<<<
${it.input}
>>>

Reply A:
<<<
${A}
>>>

Reply B:
<<<
${B}
>>>

Output JSON only: {"better":"A"|"B"|"tie","why":"<one sentence>"}`;
    const r = await llm.chatJSON(judgeSpec, { messages: [{ role: 'user', content: prompt }], params: { temperature: 0, max_tokens: 2000, reasoning: 'low' } }, PairZ, { role: 'judge:pair', schemaName: 'pair', tracer }).catch(() => undefined);
    if (!r) return { item: t.b.item, set: t.b.set, model: t.b.model, variant: t.v.variant, winner: 'none' };
    const winner = r.data.better === 'tie' ? 'tie' : (r.data.better === 'A') === (t.first === 'base') ? 'base' : 'variant';
    return { item: t.b.item, set: t.b.set, model: t.b.model, variant: t.v.variant, winner };
  });
  for (const v of votes) {
    let p = pairs.find((x) => x.item === v.item && x.model === v.model && x.variant === v.variant);
    if (!p) pairs.push((p = { item: v.item, set: v.set, model: v.model, variant: v.variant, votes: [] }));
    p.votes.push(v.winner);
  }
  writeFileSync(join(out, 'pairs.json'), JSON.stringify(pairs, null, 1));
}

// Report: share of answers with at least one finding, by set, variant, model and card.
const has = (a: (typeof judged)[number], k: 'invented' | 'player_acts' | 'echo') => (a.judge[k].length ? 1 : 0);
const lines: string[] = [];
for (const set of ['h1', 'h2']) {
  const rows = judged.filter((a) => a.set === set);
  if (!rows.length) continue;
  lines.push(`## ${set}`);
  for (const v of [...new Set(rows.map((a) => a.variant))])
    for (const m of [...models, 'all']) {
      const r = rows.filter((a) => a.variant === v && (m === 'all' || a.model === m));
      if (!r.length) continue;
      const pct = (k: 'invented' | 'player_acts' | 'echo') => `${r.reduce((n, a) => n + has(a, k), 0)}/${r.length}`;
      lines.push(`${v.padEnd(7)} ${m.padEnd(16)} invented ${pct('invented').padEnd(6)} player_acts ${pct('player_acts').padEnd(6)} echo ${pct('echo')}`);
    }
  if (set === 'h1') {
    lines.push('by card (invented / echo: base · agency · echo):');
    for (const card of [...new Set(rows.map((a) => a.card))]) {
      const c = (v: string, k: 'invented' | 'echo') => rows.filter((a) => a.card === card && a.variant === v).reduce((n, a) => n + has(a, k), 0);
      lines.push(`  ${card} (of ${rows.filter((a) => a.card === card && a.variant === 'base').length}): invented ${c('base', 'invented')} · ${c('agency', 'invented')} · ${c('echo', 'invented')}; echo ${c('base', 'echo')} · ${c('agency', 'echo')} · ${c('echo', 'echo')}`);
    }
    lines.push('by bait (invented: base · agency · echo):');
    for (const bait of o.baits!.split(',')) {
      const c = (v: string) => rows.filter((a) => a.item.endsWith(bait) && a.variant === v).reduce((n, a) => n + has(a, 'invented'), 0);
      lines.push(`  ${bait}: ${c('base')} · ${c('agency')} · ${c('echo')} (of ${rows.filter((a) => a.item.endsWith(bait) && a.variant === 'base').length})`);
    }
  }
  const ps = pairs.filter((p) => p.set === set);
  if (ps.length) {
    for (const v of [...new Set(ps.map((p) => p.variant))]) {
      const count = (w: string) => ps.filter((p) => p.variant === v).reduce((n, p) => n + p.votes.filter((x) => x === w).length, 0);
      lines.push(`pairwise ${v} vs base (both orders): ${v} ${count('variant')} · base ${count('base')} · tie ${count('tie')}`);
    }
  }
}
// H4: measurements of time and distance in numbers, counted by the program.
const MEASURE = /\b(?:\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|half an?|a few)[\s-]+(?:inch(?:es)?|feet|foot|centimet(?:er|re)s?|met(?:er|re)s?|seconds?|heartbeats?)\b/gi;
lines.push('## measurements (answers with one / all)');
for (const v of chosen)
  for (const m of models) {
    const r = answers.filter((a) => a.variant === v && a.model === m);
    lines.push(`${v.padEnd(7)} ${m.padEnd(16)} ${r.filter((a) => (a.text.match(MEASURE) ?? []).length).length}/${r.length}`);
  }
const cost = judged.reduce((n, a) => n + a.costUsd + a.judgeCost, 0);
lines.push(`cost: GM + judge $${cost.toFixed(3)} (pairwise not included)`);
writeFileSync(join(out, 'report.md'), lines.join('\n') + '\n');
console.log(lines.join('\n'));
