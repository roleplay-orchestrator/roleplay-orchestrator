/**
 * Merges verdict files written by external judges (verdicts-*.json: { [itemId]: verdict })
 * into external-verdicts.json and regenerates the report.
 *   npx tsx proto/merge-verdicts.ts runs/<dir>
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeReport } from './report.ts';

const dir = process.argv[2]!;
const vdir = join(dir, 'judge-packets');
const merged: Record<string, unknown> = {};
for (const f of readdirSync(vdir).filter((f) => f.startsWith('verdicts-') && f.endsWith('.json'))) {
  const data = JSON.parse(readFileSync(join(vdir, f), 'utf8')) as Record<string, unknown>;
  Object.assign(merged, data);
  console.log(`${f}: ${Object.keys(data).length} verdicts`);
}
writeFileSync(join(dir, 'external-verdicts.json'), JSON.stringify(merged, null, 1));
writeReport(dir);
console.log(readFileSync(join(dir, 'report.md'), 'utf8'));
