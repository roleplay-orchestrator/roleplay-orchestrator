/**
 * Starts the compatibility server (src/server/compat.ts).
 *
 *   npm run serve -- [--port 8787] [--host 127.0.0.1] [--model luna] [--style plain] [--position end|system]
 *                    [--gm-text full|off] [--no-sizer] [--sizer-model luna] [--no-promises] [--key <shared secret>] [--log data/compat/turns.jsonl]
 *                    [--canon off|auto|footnote] [--canon-model luna] [--chats data/compat/chats] [--cards data/compat/cards]
 *                    [--no-card-match] [--cache data/compat/cache] [--tui] [--heard] [--desk-model luna] [--thoughts]
 *                    [--display-details brief|full|off|<categories>] [--display-details-format plain|markdown|html]
 *                    [--format off|remind|repair|both] [--format-model luna] [--format-stream append|hold]
 *                    [--trace data/logs/compat-trace.jsonl] [--log-show brief|debug|all|off|<categories>] [--log-out stderr|<file>]
 *
 * --canon footnote (first-contact canon, docs/research/ignorance.md M2): things the player names aloud that the
 * world may not know are settled once per chat; unsure decisions show a short ((Canon settled …)) footnote, and
 * ((canon: …)) in a message overrides.
 *
 * --heard (M1): the turn desk cuts what nobody in the scene could perceive (thoughts, hidden feelings) from the
 * player's messages before the GM reads them. --desk-model picks the desk's model (default: roles.desk.model in
 * ro.config.yaml, else the answering model). --thoughts shows the GM's reasoning and plan.
 * --display-details (brief|full|off|<categories>) shows what the orchestrator did (desk, canon, format) as sections
 * in the reply's reasoning (which RisuAI shows as a collapsible <Thoughts> block), independent from --thoughts.
 * --display-details-format (plain|markdown|html) picks the formatting style (default: plain).
 * RO_COMPAT_HEARD=1, RO_COMPAT_THOUGHTS, RO_COMPAT_DISPLAY_DETAILS, RO_COMPAT_DISPLAY_DETAILS_FORMAT, and RO_COMPAT_CANON in .env set the same.
 *
 * --format (the format keeper, docs/research/format-keeper.md): the output elements the card requires (HUD lines,
 * image tags, status blocks) are read from the system messages; 'remind' lists them right before the answer, 'repair'
 * adds missing ones after it without changing the reply's words, 'both' does both. While streaming, repair can only
 * add what goes after the reply unless --format-stream hold keeps the reply back until it is repaired. RO_COMPAT_FORMAT.
 *
 * --gm-text off: no GM instructions or style brief of ours; the client's preset (RP CORE, Memorandum…) is the GM text,
 * and the server adds only the per-turn notes (size, canon), the format reminder and its program steps. RO_COMPAT_GM_TEXT.
 *
 * Point the frontend's custom OpenAI-compatible API at http://<host>:<port>/v1; the model field picks a
 * ro.config.yaml alias (luna, glm53f, haiku55…) or a vendor/model id; an unknown name is refused (404
 * model_not_found), and --model is used only when the request names no model.
 */
import { parseArgs } from 'node:util';
import { Config } from '../config/config.ts';
import { PromptLibrary } from '../prompts/library.ts';
import { CompatServer, parseDisplayDetails } from './compat.ts';
import { OWNER_SIZES } from '../engine/baseline.ts';
import { Tracer } from '../trace/trace.ts';
import { attachLiveLog } from '../trace/live.ts';
import { budgetLine, openRouterWatch } from '../llm/budget.ts';
import { CompatTui } from './tui.ts';

const { values: o } = parseArgs({
  options: {
    port: { type: 'string', default: '8787' },
    host: { type: 'string', default: '127.0.0.1' },
    model: { type: 'string' },
    style: { type: 'string', default: 'plain' },
    'gm-text': { type: 'string' },
    'no-sizer': { type: 'boolean', default: false },
    'sizer-model': { type: 'string' },
    position: { type: 'string', default: 'end' },
    'no-promises': { type: 'boolean', default: false },
    key: { type: 'string' },
    log: { type: 'string', default: 'data/compat/turns.jsonl' },
    chats: { type: 'string', default: 'data/compat/chats' },
    cards: { type: 'string', default: 'data/compat/cards' },
    'no-card-match': { type: 'boolean', default: false },
    cache: { type: 'string', default: 'data/compat/cache' },
    canon: { type: 'string' },
    'canon-model': { type: 'string' },
    heard: { type: 'boolean' },
    'desk-model': { type: 'string' },
    thoughts: { type: 'boolean' },
    'display-details': { type: 'string' },
    'display-detail': { type: 'string' },
    'thoughts-detail': { type: 'string' },
    'display-details-format': { type: 'string' },
    'display-format': { type: 'string' },
    format: { type: 'string' },
    'format-model': { type: 'string' },
    'format-stream': { type: 'string' },
    trace: { type: 'string' },
    'log-show': { type: 'string' },
    'log-out': { type: 'string' },
    tui: { type: 'boolean', default: false },
  },
});
if (o.tui && !process.stdout.isTTY) throw new Error('--tui needs a terminal (stdout is not a TTY)');

const config = Config.load({});
// After Config.load, which reads .env: RO_COMPAT_KEY may come from there.
o.key ??= process.env.RO_COMPAT_KEY;
o.canon ??= process.env.RO_COMPAT_CANON || 'off';
// RO_COMPAT_THOUGHTS was off|gm|all before it became a switch: gm and all still turn it on, all also shows brief details.
const thoughtsEnv = process.env.RO_COMPAT_THOUGHTS ?? '';
o.thoughts ??= /^(1|true|yes|on|gm|all)$/i.test(thoughtsEnv);
o['display-details'] ??= o['display-detail'] ?? o['thoughts-detail'] ?? process.env.RO_COMPAT_DISPLAY_DETAILS ?? process.env.RO_COMPAT_THOUGHTS_DETAIL ?? (/^all$/i.test(thoughtsEnv) ? 'brief' : 'off');
o['display-details-format'] ??= o['display-format'] ?? process.env.RO_COMPAT_DISPLAY_DETAILS_FORMAT ?? process.env.RO_COMPAT_DISPLAY_FORMAT ?? 'plain';
o.heard ??= /^(1|true|yes|on)$/i.test(process.env.RO_COMPAT_HEARD ?? '');
o.format ??= process.env.RO_COMPAT_FORMAT || 'off';
o['format-stream'] ??= process.env.RO_COMPAT_FORMAT_STREAM || 'append';
o['gm-text'] ??= process.env.RO_COMPAT_GM_TEXT || 'full';
if (!['full', 'off'].includes(o['gm-text'])) throw new Error(`--gm-text ${o['gm-text']}: use full or off`);
if (!['off', 'remind', 'repair', 'both'].includes(o.format)) throw new Error(`--format ${o.format}: use off, remind, repair or both`);
if (!['append', 'hold'].includes(o['format-stream'])) throw new Error(`--format-stream ${o['format-stream']}: use append or hold`);
if (o['format-model']) config.model(o['format-model']);
if (!['off', 'auto', 'footnote'].includes(o.canon)) throw new Error(`--canon ${o.canon}: use off, auto or footnote`);
if (!['plain', 'markdown', 'html'].includes(o['display-details-format'])) throw new Error(`--display-details-format ${o['display-details-format']}: use plain, markdown or html`);
if (o['display-details']) parseDisplayDetails(o['display-details']);
// The desk runs with --heard or --canon; say which model it uses (a typo in --desk-model fails here, not mid-game).
const deskRef = o['desk-model'] ?? config.data.roles.desk?.model;
const deskModel = o.heard || o.canon !== 'off' ? (deskRef ? config.model(deskRef).model : 'the answering model') : 'off';
const role = config.role('compat');
// The full trace of every answer (all model calls with their messages, and what each step decided), and the live log.
const traceFile = o.trace ?? process.env.RO_TRACE ?? 'data/logs/compat-trace.jsonl';
const tracer = new Tracer(traceFile, undefined, 2000);
// What is left on OpenRouter, shown at the end of each turn in the live log (read with the client's key when the server has none).
const budget = openRouterWatch(config.providers(), () => server.clientKey());
// With --tui the live log and these startup lines go to the screen's Log tab (kept until the screen exists).
let tui: CompatTui | undefined;
const early: string[] = [];
const screenWrite = (t: string) => (tui ? tui.write(t) : early.push(t));
const live = attachLiveLog(tracer, { show: o['log-show'], out: o['log-out'], ...(budget ? { budget } : {}), ...(o.tui ? { write: screenWrite } : {}) });
const say = (t: string) => (o.tui ? screenWrite(`${t}\n`) : console.log(t));
const warn = (t: string) => (o.tui ? screenWrite(`${t}\n`) : console.warn(t));
const server: CompatServer = new CompatServer({
  tracer,
  config,
  llm: config.createClient({ cacheMode: 'off' }),
  prompts: PromptLibrary.load('prompts'),
  defaultModel: o.model ?? role.spec.model,
  style: o.style ? o.style.split(',').filter(Boolean) : [],
  gmText: o['gm-text'] as 'full' | 'off',
  promises: !o['no-promises'],
  position: o.position === 'system' ? 'system' : 'end',
  key: o.key || undefined,
  logFile: o.log || undefined,
  ...(o.chats ? { chatsDir: o.chats } : {}),
  ...(o.cards ? { cardsDir: o.cards } : {}),
  cardMatch: !o['no-card-match'],
  ...(o.cache ? { cacheDir: o.cache } : {}),
  canon: o.canon as 'off' | 'auto' | 'footnote',
  ...(o['canon-model'] ? { canonModel: o['canon-model'] } : {}),
  heard: o.heard,
  ...(o['desk-model'] ? { deskModel: o['desk-model'] } : {}),
  thoughts: !!o.thoughts,
  displayDetails: o['display-details'],
  displayDetailsFormat: o['display-details-format'] as 'plain' | 'markdown' | 'html',
  format: o.format as 'off' | 'remind' | 'repair' | 'both',
  formatStream: o['format-stream'] as 'append' | 'hold',
  ...(o['format-model'] ? { formatModel: o['format-model'] } : {}),
  ...(o['no-sizer'] ? {} : { sizer: OWNER_SIZES }),
  ...(o['sizer-model'] ? { sizerModel: o['sizer-model'] } : {}),
});
const shelf = server.cards.load();
await server.listen(Number(o.port), o.host);
if (o.tui) {
  tui = new CompatTui({
    server,
    tracer,
    url: `http://${o.host}:${o.port}/v1`,
    ...(budget ? { budget } : {}),
    onQuit: () => {
      tui!.stop();
      process.exit(0);
    },
  });
  for (const t of early.splice(0)) tui.write(t);
  tui.start();
}
// Without a provider key on this machine the frontend's key is used (unless --key is set): say so up front.
const keyless = !config.createClient({ cacheMode: 'off' }).provider(role.spec.provider).apiKey;
if (keyless)
  say(
    o.key
      ? `Warning: provider "${role.spec.provider}" has no API key on this machine and --key is set, so the client's key is not passed on. Put OPENROUTER_API_KEY=... in .env in the project folder.`
      : `Note: provider "${role.spec.provider}" has no API key on this machine (OPENROUTER_API_KEY in .env or the environment). The API key you enter in the client will be used for it.`,
  );
say(`Roleplay Orchestrator compatibility server: http://${o.host}:${o.port}/v1  (model when the client names none: ${o.model ?? role.spec.model}; unknown names are refused; GM text ${o['gm-text'] === 'off' ? 'off (the preset is the GM text)' : `ours, style ${o.style || 'none'}`}; reply size ${o['no-sizer'] ? 'not managed (--style length,plain fixes it)' : 'decided per turn'}; canon ${o.canon}; thoughts cut ${o.heard ? 'on' : 'off'}; desk ${deskModel}; shown reasoning ${o.thoughts ? 'on' : 'off'}; display details ${o['display-details']} [${o['display-details-format']}]; format keeper ${o.format}${o.format === 'repair' || o.format === 'both' ? ` (stream: ${o['format-stream']})` : ''})`);
say(`Trace: ${traceFile} · live log: ${live} (npm run logs -- --follow ${traceFile} --show debug)`);
say(
  shelf.loaded.length
    ? `Cards (${o.cards}): ${shelf.loaded.map((c) => c.name).join(', ')}${o['no-card-match'] ? ' — not matched to chats (--no-card-match)' : ' — a chat whose greeting or description matches one is played with it'}`
    : `Cards: none in ${o.cards} (put PNG, CHARX or JSON cards there to play with the card's full lorebook and images checked)`,
);
for (const e of shelf.errors) warn(`Card not loaded: ${e}`);
if (budget) {
  await budget.refresh();
  say(`OpenRouter budget: ${budget.last() ? budgetLine(budget.last()) : keyless ? 'shown after the first answer (read with the key the client sends)' : budgetLine(undefined)}`);
}
if (o.host !== '127.0.0.1' && o.host !== 'localhost' && !o.key) warn('Warning: listening beyond localhost without --key; anyone who can reach this port spends your API credits.');
