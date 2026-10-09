import { z } from 'zod';
import { LLMClient, providerFromEnv } from '../src/llm/client.ts';
import { Tracer } from '../src/trace/trace.ts';

const client = new LLMClient([providerFromEnv('claw')]);
const tracer = new Tracer('runs/smoke-trace.jsonl');
const Schema = z.object({ events: z.array(z.object({ kind: z.enum(['speech', 'action', 'thought']), text: z.string() })) });
const models = process.argv.slice(2);
await Promise.all(models.map(async (m) => {
  for (const mode of ['prompt', 'json_object', 'json_schema'] as const) {
    const t0 = Date.now();
    try {
      const r = await client.chatJSON({ provider: 'claw', model: m, structured: mode }, {
        messages: [
          { role: 'system', content: 'Split the player input into events. Output JSON: {"events":[{"kind":"speech"|"action"|"thought","text":string}]}. Output only JSON.' },
          { role: 'user', content: '*I lean over the desk and pull the drawer open.* "Edgar, what is this?" (He is hiding something.)' },
        ],
        params: { temperature: 0.2, max_tokens: 1500 },
        noCache: true,
      }, Schema, { tracer, role: 'arbiter-test', schemaName: 'events' });
      console.log(`${m} [${mode}] ok calls=${r.calls} ${Date.now()-t0}ms in=${r.usage.promptTokens} out=${r.usage.completionTokens} ::`, JSON.stringify(r.data).slice(0, 200));
    } catch (e: any) {
      console.log(`${m} [${mode}] FAIL ${Date.now()-t0}ms ::`, e.kind, e.message.slice(0, 200));
    }
  }
}));
console.log(client.totals);
