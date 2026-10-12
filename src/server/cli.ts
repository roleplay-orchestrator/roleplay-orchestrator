/**
 * Starts the compatibility server (src/server/compat.ts).
 *
 *   npm run serve -- [--port 8787] [--host 127.0.0.1] [--model luna] [--style plain] [--position end|system]
 *                    [--no-sizer] [--sizer-model luna] [--no-promises] [--key <shared secret>] [--log data/compat/turns.jsonl]
 *                    [--canon off|auto|footnote] [--canon-model luna]
 *                    [--trace data/logs/compat-trace.jsonl] [--log-show brief|debug|all|off|<categories>] [--log-out stderr|<file>]
 *
 * --canon footnote (first-contact canon, docs/research/ignorance.md M2): things the player names aloud that the
 * world may not know are settled once per chat; unsure decisions show a short ((Canon settled …)) footnote, and
 * ((canon: …)) in a message overrides.
 *
 * Point the frontend's custom OpenAI-compatible API at http://<host>:<port>/v1; the model field picks a
 * ro.config.yaml alias (luna, glm53f, haiku55…) or a vendor/model id; an unknown name is refused (404
 * model_not_found), and --model is used only when the request names no model.
 */
import { parseArgs } from 'node:util';
import { Config } from '../config/config.ts';
import { PromptLibrary } from '../prompts/library.ts';
import { CompatServer } from './compat.ts';
import { OWNER_SIZES } from '../engine/baseline.ts';
import { Tracer } from '../trace/trace.ts';
import { attachLiveLog } from '../trace/live.ts';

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
    key: { type: 'string' },
    log: { type: 'string', default: 'data/compat/turns.jsonl' },
    canon: { type: 'string', default: 'off' },
    'canon-model': { type: 'string' },
    trace: { type: 'string' },
    'log-show': { type: 'string' },
    'log-out': { type: 'string' },
  },
});

const config = Config.load({});
// After Config.load, which reads .env: RO_COMPAT_KEY may come from there.
o.key ??= process.env.RO_COMPAT_KEY;
const role = config.role('compat');
// The full trace of every answer (all model calls with their messages, and what each step decided), and the live log.
const traceFile = o.trace ?? process.env.RO_TRACE ?? 'data/logs/compat-trace.jsonl';
const tracer = new Tracer(traceFile, undefined, 2000);
const live = attachLiveLog(tracer, { show: o['log-show'], out: o['log-out'] });
const server = new CompatServer({
  tracer,
  config,
  llm: config.createClient({ cacheMode: 'off' }),
  prompts: PromptLibrary.load('prompts'),
  defaultModel: o.model ?? role.spec.model,
  style: o.style ? o.style.split(',').filter(Boolean) : [],
  promises: !o['no-promises'],
  position: o.position === 'system' ? 'system' : 'end',
  key: o.key || undefined,
  logFile: o.log || undefined,
  canon: o.canon === 'auto' || o.canon === 'footnote' ? o.canon : 'off',
  ...(o['canon-model'] ? { canonModel: o['canon-model'] } : {}),
  ...(o['no-sizer'] ? {} : { sizer: OWNER_SIZES }),
  ...(o['sizer-model'] ? { sizerModel: o['sizer-model'] } : {}),
});
await server.listen(Number(o.port), o.host);
// Without a provider key on this machine the frontend's key is used (unless --key is set): say so up front.
const keyless = !config.createClient({ cacheMode: 'off' }).provider(role.spec.provider).apiKey;
if (keyless)
  console.log(
    o.key
      ? `Warning: provider "${role.spec.provider}" has no API key on this machine and --key is set, so the client's key is not passed on. Put OPENROUTER_API_KEY=... in .env next to ro.config.yaml.`
      : `Note: provider "${role.spec.provider}" has no API key on this machine (OPENROUTER_API_KEY in .env or the environment). The API key you enter in the client will be used for it.`,
  );
console.log(`Roleplay Orchestrator compatibility server: http://${o.host}:${o.port}/v1  (model when the client names none: ${o.model ?? role.spec.model}; unknown names are refused; style ${o.style || 'none'}; reply size ${o['no-sizer'] ? 'not managed (--style length,plain fixes it)' : 'decided per turn'}; canon ${o.canon})`);
console.log(`Trace: ${traceFile} · live log: ${live} (npm run logs -- --follow ${traceFile} --show debug)`);
if (o.host !== '127.0.0.1' && o.host !== 'localhost' && !o.key) console.warn('Warning: listening beyond localhost without --key; anyone who can reach this port spends your API credits.');
