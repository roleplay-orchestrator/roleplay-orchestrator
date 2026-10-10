/**
 * Checks that the GM follows the size it is given: restores the first turns of a recorded session, then
 * answers hand-made inputs whose right size is clear, and prints the decided size and the words written.
 *   npx tsx scripts/size-check.ts <record.json> luna glm53f …
 */
import { readFileSync } from 'node:fs';
import { Config } from '../src/config/config.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { loadScenarios } from '../src/bench/scenario.ts';
import { engineConfig } from '../src/bench/runner.ts';
import { BaselineEngine, OWNER_SIZES } from '../src/engine/baseline.ts';

const [recordFile, ...models] = process.argv.slice(2);
const rec = JSON.parse(readFileSync(recordFile!, 'utf8')) as { scenario: string; transcript: { stepId: string; kind: string; text: string }[] };
const scenario = loadScenarios('scenarios').find((s) => s.id === rec.scenario)!;
const path = rec.transcript
  .filter((e) => e.stepId === 'start' || Number(e.stepId.slice(1)) <= 5)
  .map((e) => ({ role: (e.stepId === 'start' ? 'opening' : e.kind === 'player' ? 'player' : 'gm') as 'opening' | 'player' | 'gm', text: e.text, turn: e.stepId }));
const inputs = ['"What is your name?"', '"Thank you. That is kind of you."', '"Could you tell me the whole story of this cathedral, from the very beginning? I want to understand where I am."'];
for (const model of models) {
  const config = engineConfig(Config.load({}), model);
  const row: string[] = [];
  for (const input of inputs) {
    const e = new BaselineEngine(scenario, { llm: config.createClient({ cacheMode: 'off' }), config, prompts: PromptLibrary.load('prompts'), variant: 'size-check' }, { card: 'gm', plan: true, main: 'baseline.main-gm', style: ['plain'], sizer: OWNER_SIZES, name: 'gm-sized' });
    e.restore(path);
    const out = await e.step({ id: 't6', player: input });
    const size = /\[t6\] size: (\w+)/.exec(e.storyLog())?.[1];
    row.push(`${size}: ${out.visible.split(/\s+/).length} words`);
  }
  console.log(model.padEnd(16), row.join(' | '));
}
