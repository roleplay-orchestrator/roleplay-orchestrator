/**
 * Checks the reply-size decision (prompts/gm/size.md) on hand-made turns whose right size is clear.
 *   npx tsx scripts/sizer-eval.ts luna or-ds-flash-nr
 */
import { z } from 'zod';
import { Config } from '../src/config/config.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { OWNER_SIZES } from '../src/engine/baseline.ts';
const config = Config.load({});
const llm = config.createClient({ cacheMode: 'off' });
const prompts = PromptLibrary.load('prompts');
const last = `Aniel set the Bible down on the altar. "You may stay for the noon meal if you like. Sister Mira will be back soon with bread from the market." She studied his strange shoes for a moment, then smiled. "Where did you say you came from?"`;
const cases: [string, string, string][] = [
  ['short', '"Thank you, that is very kind."', ''],
  ['short', '"What is your name?"', ''],
  ['short', 'Nao nodded and sat down on the nearest pew.', ''],
  ['medium', 'Nao told her about the train and the station, then asked whether anyone in town fixed strange devices, holding out his dead phone. He watched her face carefully to see if the word "phone" meant anything.', ''],
  ['long', 'Nao spent the next three days working for the baker, learning the town.', 'Three days pass.'],
  ['long', '"Could you tell me the story of this cathedral, from the very beginning? I want to understand where I am."', ''],
];
const SizeZ = z.object({ size: z.enum(['short', 'medium', 'long']), why: z.string().nullish() });
for (const model of process.argv.slice(2)) {
  const got: string[] = [];
  for (const [want, input, events] of cases) {
    const p = prompts.render('gm.size', { player: 'Nao', last, input, events: events ? `- ${events}` : '', ...OWNER_SIZES }).text;
    const r = await llm.chatJSON(config.model(model), { messages: [{ role: 'user', content: p }], params: { temperature: 0, max_tokens: 200 } }, SizeZ, { schemaName: 'size' });
    got.push(`${want}->${r.data.size}`);
  }
  console.log(model, got.join('  '));
}
