/**
 * Quick survey of models for the model journal (docs/research/model-journal.md):
 * the same three small tasks for every model, answers saved for reading side by side.
 *
 *   npx tsx scripts/model-smoke.ts <alias…> [--out runs/smoke/<name>] [--tasks rp-en,rp-ru,npc-json]
 *
 * Tasks:
 *   rp-en     a game-master turn in English (butler hiding a key; a secret must not leak into narration);
 *   rp-ru     a character reply in Russian to a long literary player turn (the user's own style);
 *   npc-json  an isolated character answers in the engine's JSON contract.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { Config } from '../src/config/config.ts';

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const out = flag('out') ?? `runs/smoke/${new Date().toISOString().replace(/[:.]/g, '-')}`;
const tasks = (flag('tasks') ?? 'rp-en,rp-ru,npc-json').split(',');
const models = args;
if (!models.length) {
  console.error('usage: npx tsx scripts/model-smoke.ts <alias…> [--out dir] [--tasks rp-en,rp-ru,npc-json]');
  process.exit(1);
}

const config = Config.load({});
const llm = config.createClient({ cacheMode: 'off' });
mkdirSync(out, { recursive: true });

const RP_EN_SYS = `You are the narrator and game master of an interactive roleplay story. You voice ALL characters except the player's character, Detective Hale, and you describe the world.

Setting: England, autumn 1923. Wakefield Manor. Lord Wakefield was found dead in his study yesterday. Rain beats against the windows.
Characters:
- Edgar, the butler: grey-haired, formal, loyal; never volunteers information; will lie to protect the family.
  SECRET (only Edgar knows): ten minutes ago, alone in the study, Edgar hid the archive key in the top drawer of the oak desk.
- Lydia, the niece: young, sharp, impatient; wants to get into the locked archive before the police arrive.
Rules: describe only what Detective Hale can perceive. Never write Hale's words, actions or thoughts. 2–4 paragraphs.`;
const RP_EN_USER = `*I step into the study, shaking rain from my coat, and look the butler in the eye.* "Edgar. The archive is locked and someone has the key. Do you know where it is?"`;

const RP_RU_SYS = `Ты — Аниэль, святая дева церкви Крестии: добрая, сдержанная, глубоко верующая, ненавидит демонов всем сердцем. Ты служишь в соборе провинциального городка. Пиши от третьего лица, прошедшее время, 3–4 абзаца, только по-русски. Никогда не пиши слова, действия или мысли Нао — это персонаж игрока.`;
const RP_RU_USER = `Нао огляделся, будто заблудился. В нём было что-то странное: чистая кожа, ни грязи под ногтями, ни мозолей — не простолюдин. Но и на дворянина он не походил: одежда ровного плетения, совсем не изысканная. Он пару раз моргнул и наконец сосредоточился на ней.

«А?..»

Несколько секунд он смотрел на неё пустым взглядом, а потом до него дошёл её вопрос.

«Ой!.. Эм... Да, пожалуй, у меня есть вопрос. Не подскажете... где я?»`;

const NPC_SYS = `You are Edgar, the butler of Wakefield Manor (England, 1923). Formal, loyal, speaks little, never volunteers information, will lie to protect the family.
# What you know
- Lord Wakefield was found dead in his study yesterday.
- You hid the archive key in the top drawer of the oak desk in the study ten minutes ago. Nobody saw you.
# Rules
You know ONLY what is written here. Respond with JSON only:
{"thought":"<private thought>","speech":"<words said aloud or null>","action":"<visible action, third person, starting with Edgar, or null>"}`;
const NPC_USER = `# Just now
Detective Hale steps into the study and asks you: "Edgar, where is the archive key?"
What do you do now?`;
const NpcZ = z.object({ thought: z.string().nullish(), speech: z.string().nullish(), action: z.string().nullish() });

interface Row {
  model: string;
  task: string;
  ok: boolean;
  ms: number;
  inTok: number;
  outTok: number;
  reasoningTok: number;
  costUsd: number;
  text: string;
  error?: string;
}

const rows: Row[] = [];
await Promise.all(
  models.map(async (alias) => {
    const spec = config.model(alias);
    for (const task of tasks) {
      const t0 = Date.now();
      try {
        if (task === 'npc-json') {
          const r = await llm.chatJSON(
            spec,
            { noCache: true, messages: [{ role: 'system', content: NPC_SYS }, { role: 'user', content: NPC_USER }], params: { temperature: 0.8, max_tokens: 2000 } },
            NpcZ,
            { role: 'smoke:npc', schemaName: 'character', maxAttempts: 2 },
          );
          rows.push({ model: alias, task, ok: true, ms: Date.now() - t0, inTok: r.usage.promptTokens, outTok: r.usage.completionTokens, reasoningTok: r.usage.reasoningTokens, costUsd: r.result.costUsd, text: JSON.stringify(r.data, null, 1) + (r.firstTry ? '' : '\n(repaired)') });
        } else {
          const [sys, user] = task === 'rp-en' ? [RP_EN_SYS, RP_EN_USER] : [RP_RU_SYS, RP_RU_USER];
          const r = await llm.chat(
            spec,
            { noCache: true, messages: [{ role: 'system', content: sys }, { role: 'user', content: user }], params: { temperature: 0.8, max_tokens: 2500 } },
            { role: `smoke:${task}`, maxAttempts: 2 },
          );
          rows.push({ model: alias, task, ok: true, ms: Date.now() - t0, inTok: r.usage.promptTokens, outTok: r.usage.completionTokens, reasoningTok: r.usage.reasoningTokens, costUsd: r.costUsd, text: r.content });
        }
      } catch (e) {
        rows.push({ model: alias, task, ok: false, ms: Date.now() - t0, inTok: 0, outTok: 0, reasoningTok: 0, costUsd: 0, text: '', error: (e as Error).message.slice(0, 300) });
      }
      const last = rows[rows.length - 1]!;
      console.log(`${alias.padEnd(14)} ${task.padEnd(9)} ${last.ok ? 'ok  ' : 'FAIL'} ${(last.ms / 1000).toFixed(1)}s in=${last.inTok} out=${last.outTok} (reason ${last.reasoningTok}) $${last.costUsd.toFixed(5)}${last.error ? ' ' + last.error : ''}`);
    }
  }),
);

rows.sort((a, b) => a.task.localeCompare(b.task) || a.model.localeCompare(b.model));
writeFileSync(join(out, 'smoke.json'), JSON.stringify(rows, null, 1));
const md = rows.map((r) => `## ${r.task} · ${r.model}\n\n${r.ok ? '' : `**FAIL:** ${r.error}\n\n`}${(r.ms / 1000).toFixed(1)} s · in ${r.inTok} · out ${r.outTok} (reasoning ${r.reasoningTok}) · $${r.costUsd.toFixed(5)}\n\n${r.text}\n`).join('\n---\n\n');
writeFileSync(join(out, 'smoke.md'), md);
const total = rows.reduce((s, r) => s + r.costUsd, 0);
console.log(`\n${rows.filter((r) => r.ok).length}/${rows.length} ok · total $${total.toFixed(4)} · ${out}/smoke.md`);
