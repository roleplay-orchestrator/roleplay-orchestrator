/**
 * Port check (stage 1): replays the baseline runs of prototype run A through the new engine (src/engine/baseline.ts)
 * from recorded answers (runs/cache) and compares transcripts and probe answers with the originals. No network calls.
 * Result at the pause (2026-10-10): 12/12 transcripts and 33/33 probe answers identical, 0 network calls.
 */
import { readFileSync } from 'node:fs';
import { Config } from '../src/config/config.ts';
import { ResponseCache } from '../src/llm/cache.ts';
import { LLMClient } from '../src/llm/client.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { loadScenarios } from '../src/bench/scenario.ts';
import { playScenario } from '../src/bench/runner.ts';
import { engineFactory, renderTranscript } from '../src/engine/types.ts';
import '../src/engine/baseline.ts';

// Run from the repository root: npx tsx scripts/verify-baseline-port.mts
const orig = JSON.parse(readFileSync('runs/proto-2026-10-09T09-38-42-511Z-A-deepseek/results.json', 'utf8'));
const config = Config.load({ env: {} }).withEngineModel('ds-flash');
const llm = new LLMClient(config.providers(), new ResponseCache('runs/cache', 'replay'), config.prices());
const prompts = PromptLibrary.load('prompts');
const scenarios = loadScenarios('scenarios');
let same = 0, total = 0, probesSame = 0, probesTotal = 0;
for (const r of orig.records.filter((x: any) => x.mode === 'baseline')) {
  const s = scenarios.find((x) => x.id === r.scenario)!;
  const engine = engineFactory('baseline')(s, { llm, config, prompts, variant: `A-deepseek-baseline-${r.run}` });
  const rec = await playScenario(engine, s, { key: 'x', scenario: s.id, scenarioHash: '', mode: 'baseline', model: '', modelAlias: '', run: r.run, variant: '', startedAt: '' }, undefined, () => {});
  total++;
  const ok = renderTranscript(rec.transcript) === r.transcript;
  if (ok) same++;
  else console.log('DIFF', r.scenario, r.run, rec.error?.message);
  for (const p of r.probes) {
    probesTotal++;
    if (rec.probes.find((q) => q.probeId === p.probeId)?.answer === p.answer) probesSame++;
  }
}
console.log(`baseline transcripts identical: ${same}/${total}; probe answers identical: ${probesSame}/${probesTotal}; network calls: ${llm.totals.calls - llm.totals.replayed}`);
