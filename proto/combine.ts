/**
 * Combines several prototype run directories (same engine model) into one, so that modes
 * run at different times can be compared and judged together.
 *   npx tsx proto/combine.ts runs/combined-A runs/<dir1> runs/<dir2> ...
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJudgePackets, type RunRecord } from './run.ts';
import { writeReport } from './report.ts';

const [out, ...dirs] = process.argv.slice(2);
if (!out || !dirs.length) throw new Error('usage: combine <out> <dir...>');
let model = '';
let judgeModel = '';
const records: RunRecord[] = [];
for (const d of dirs) {
  const data = JSON.parse(readFileSync(join(d, 'results.json'), 'utf8')) as { model: string; judgeModel: string; records: RunRecord[] };
  if (model && data.model !== model) throw new Error(`model mismatch: ${data.model} vs ${model}`);
  model = data.model;
  judgeModel = data.judgeModel;
  records.push(...data.records);
}
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'results.json'), JSON.stringify({ model, judgeModel, records, sources: dirs }, null, 1));
writeJudgePackets(out, records);
writeReport(out);
console.log(readFileSync(join(out, 'report.md'), 'utf8'));
