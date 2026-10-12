/**
 * Builds the blind-evaluation page from a pairs file (scripts/human-pairs.ts writes pairs.json): the texts split
 * into turns, a note under every turn, a summary of the notes next to the verdict (scripts/human-eval.template.html).
 *
 *   npx tsx scripts/eval-page.ts runs/human/eval5 [--title "…"] [--heading "…"] [--lead "…"] [--placeholder "…"]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export interface EvalPageText {
  title: string;
  heading: string;
  lead: string;
  placeholder?: string;
}

export const DEFAULT_TEXT: EvalPageText = {
  title: 'Слепые пары по ходам',
  heading: 'Какая история лучше?',
  lead: 'Две системы вели одну и ту же сессию; тексты разбиты на ходы: реплика игрока (серым) и ответ ГМ. Под каждым ходом можно отметить промах или удачу и записать заметку — в конце пары все заметки собраны рядом с выбором. Реплики игрока в A и B различаются: игрок отвечает на то, что прочитал. Какая система какая — не показано.',
  placeholder: 'Почему (по желанию)',
};

const TEMPLATE = fileURLToPath(new URL('./human-eval.template.html', import.meta.url));
const json = (x: unknown) => JSON.stringify(x).replace(/</g, '\\u003c');

export function buildEvalPage(pairs: unknown[], text: EvalPageText): string {
  const t = readFileSync(TEMPLATE, 'utf8');
  for (const mark of ['/*TITLE*/', '/*CONFIG*/', '/*PAIRS*/']) if (!t.includes(mark)) throw new Error(`template lacks ${mark}`);
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return t.replace('/*TITLE*/', esc(text.title)).replace('/*CONFIG*/', json(text)).replace('/*PAIRS*/', json(pairs));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { values: o, positionals } = parseArgs({ allowPositionals: true, options: { title: { type: 'string' }, heading: { type: 'string' }, lead: { type: 'string' }, placeholder: { type: 'string' } } });
  const dir = positionals[0];
  if (!dir) throw new Error('usage: eval-page.ts <eval dir> [--title …] [--heading …] [--lead …] [--placeholder …]');
  const pairs = JSON.parse(readFileSync(join(dir, 'pairs.json'), 'utf8')) as unknown[];
  const text = { title: o.title ?? DEFAULT_TEXT.title, heading: o.heading ?? DEFAULT_TEXT.heading, lead: o.lead ?? DEFAULT_TEXT.lead, placeholder: o.placeholder ?? DEFAULT_TEXT.placeholder };
  writeFileSync(join(dir, 'eval.html'), buildEvalPage(pairs, text));
  console.log(`${pairs.length} pair(s) → ${join(dir, 'eval.html')}`);
}
