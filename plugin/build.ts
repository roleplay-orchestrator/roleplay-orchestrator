/**
 * Builds the RisuAI plugin into one file: `npm run plugin` → plugin/dist/roleplay_orchestrator.js (docs/plugin.md).
 * The engine code is shared with the server; Node modules are swapped for small browser stand-ins (plugin/shims), and
 * the prompts the plugin uses are bundled already checked and precompiled: RisuAI runs plugins in a sandbox whose CSP
 * forbids generating code at run time (no 'unsafe-eval'), so Handlebars may not compile there.
 */
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTemplateFile, precompileTemplate } from '../src/prompts/library.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
export const PLUGIN_VERSION = '0.3.0';
/** Every prompt the plugin renders (test/plugin.test.ts checks the list against plugin/src). */
export const PROMPTS = ['gm/desk.md', 'gm/listeners.md', 'canon/decide.md', 'world/primer.md', 'world/facts.md', 'story/write.md', 'story/tick.md'];

const header = [
  '//@name roleplay_orchestrator',
  '//@display-name Roleplay Orchestrator',
  '//@api 3.0',
  `//@version ${PLUGIN_VERSION}`,
  '// Built from roleplay-orchestrator (plugin/src). Rewrites the main request only;',
  "// the auxiliary model set in RisuAI does the desk and canon calls. Panel: settings menu or chat menu → Roleplay Orchestrator.",
].join('\n');

export async function buildPlugin(outfile = join(here, 'dist', 'roleplay_orchestrator.js')): Promise<string> {
  // Each entry is JS source: the spec Handlebars' precompiler writes is code (functions), not data.
  const prompts = PROMPTS.map((p) => {
    const source = `prompts/${p}`;
    const { meta, body } = parseTemplateFile(readFileSync(join(root, source), 'utf8'), source);
    const { specSource, hash } = precompileTemplate(meta, body, source);
    return `{meta:${JSON.stringify(meta)},body:${JSON.stringify(body)},hash:${JSON.stringify(hash)},source:${JSON.stringify(source)},spec:${specSource}}`;
  });
  const shim = (f: string) => join(here, 'shims', f);
  await build({
    entryPoints: [join(here, 'src', 'main.ts')],
    outfile,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    charset: 'utf8',
    legalComments: 'none',
    banner: { js: header },
    define: { __RO_VERSION__: JSON.stringify(PLUGIN_VERSION) },
    // Handlebars falls back to its own small SourceNode when source-map is missing; the plugin never needs source maps.
    alias: { 'node:crypto': shim('crypto.ts'), 'node:fs': shim('empty.ts'), 'node:path': shim('empty.ts'), yaml: shim('empty.ts'), 'source-map': shim('empty.ts') },
    minify: true,
    plugins: [
      {
        name: 'ro-prompts',
        setup(b) {
          b.onResolve({ filter: /^virtual:ro-prompts$/ }, () => ({ path: 'ro-prompts', namespace: 'ro' }));
          b.onLoad({ filter: /.*/, namespace: 'ro' }, () => ({ contents: `export default [${prompts.join(',')}];`, loader: 'js' }));
        },
      },
    ],
    logLevel: 'warning',
  });
  return outfile;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = await buildPlugin();
  console.log(`Built ${out} (${(readFileSync(out).length / 1024).toFixed(0)} KB). Import it in RisuAI: settings → plugins.`);
}
