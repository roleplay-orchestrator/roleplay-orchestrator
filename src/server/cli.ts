/**
 * Starts the compatibility server (src/server/compat.ts).
 *
 *   npm run serve -- [--port 8787] [--host 127.0.0.1] [--model luna] [--style plain] [--position end|system]
 *                    [--no-sizer] [--sizer-model luna] [--no-promises] [--key <shared secret>] [--log data/compat/turns.jsonl]
 *
 * Point the frontend's custom OpenAI-compatible API at http://<host>:<port>/v1; the model field picks a
 * ro.config.yaml alias (luna, glm53f, haiku55…) or a vendor/model id; anything else uses --model.
 */
import { parseArgs } from 'node:util';
import { Config } from '../config/config.ts';
import { PromptLibrary } from '../prompts/library.ts';
import { CompatServer } from './compat.ts';
import { OWNER_SIZES } from '../engine/baseline.ts';

const { values: o } = parseArgs({
  options: {
    port: { type: 'string', default: '8787' },
    host: { type: 'string', default: '127.0.0.1' },
    model: { type: 'string' },
    style: { type: 'string', default: 'plain' },
    'no-sizer': { type: 'boolean', default: false },
    'sizer-model': { type: 'string' },
    position: { type: 'string', default: 'end' },
    'no-promises': { type: 'boolean', default: false },
    key: { type: 'string', default: process.env.RO_COMPAT_KEY },
    log: { type: 'string', default: 'data/compat/turns.jsonl' },
  },
});

const config = Config.load({});
const role = config.role('compat');
const server = new CompatServer({
  config,
  llm: config.createClient({ cacheMode: 'off' }),
  prompts: PromptLibrary.load('prompts'),
  defaultModel: o.model ?? role.spec.model,
  style: o.style ? o.style.split(',').filter(Boolean) : [],
  promises: !o['no-promises'],
  position: o.position === 'system' ? 'system' : 'end',
  key: o.key || undefined,
  logFile: o.log || undefined,
  ...(o['no-sizer'] ? {} : { sizer: OWNER_SIZES }),
  ...(o['sizer-model'] ? { sizerModel: o['sizer-model'] } : {}),
});
await server.listen(Number(o.port), o.host);
console.log(`Roleplay Orchestrator compatibility server: http://${o.host}:${o.port}/v1  (default model ${o.model ?? role.spec.model}; style ${o.style || 'none'}; reply size ${o['no-sizer'] ? 'not managed (--style length,plain fixes it)' : 'decided per turn'})`);
if (o.host !== '127.0.0.1' && o.host !== 'localhost' && !o.key) console.warn('Warning: listening beyond localhost without --key; anyone who can reach this port spends your API credits.');
