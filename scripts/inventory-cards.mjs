#!/usr/bin/env node
/**
 * Research helper: inventories which card features real Risu cards use (input for stage 5).
 *   node scripts/inventory-cards.mjs <card.json | dir-with-card.json-and-module.risum> ...  > docs/research/sample-cards.md
 * Reads CCv3 JSON (Risu exports keep Risu data in data.extensions.risuai). Text content is not copied:
 * only counts, sizes and feature flags.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

const kb = (n) => `${(n / 1024).toFixed(0)} KB`;
const len = (s) => (typeof s === 'string' ? s.length : 0);

function inventory(arg) {
  const isDir = statSync(arg).isDirectory();
  const cardPath = isDir ? join(arg, 'card.json') : arg;
  const modulePath = isDir ? join(arg, 'module.risum') : undefined;
  const j = JSON.parse(readFileSync(cardPath, 'utf8'));
  const d = j.data ?? j;
  const risu = d.extensions?.risuai ?? {};
  const book = d.character_book?.entries ?? [];
  const decorators = book.filter((e) => /^\s*@@/m.test(e.content ?? '')).length;
  const folders = book.filter((e) => e.mode === 'folder' || e.extensions?.risu_folder || e.extensions?.folder).length;
  const scripts = risu.customScripts ?? [];
  const scriptTypes = {};
  for (const s of scripts) scriptTypes[s.type ?? '?'] = (scriptTypes[s.type ?? '?'] ?? 0) + 1;
  const triggers = risu.triggerscript ?? [];
  const lua = triggers.filter((t) => (t.effect ?? []).some((e) => /lua/i.test(e.type ?? ''))).length;
  const assets = d.assets ?? [];
  const schemes = {};
  for (const a of assets) {
    const m = /^([a-z_]+):/i.exec(a.uri ?? '');
    const k = a.uri === 'PLACEHOLDER' ? 'PLACEHOLDER' : m ? m[1] : a.uri?.startsWith('__asset') ? '__asset' : '?';
    schemes[k] = (schemes[k] ?? 0) + 1;
  }
  const cbs = (JSON.stringify(d).match(/\{\{[a-z_]+::?/gi) ?? []).length;
  return {
    file: basename(isDir ? arg : cardPath),
    name: d.name,
    spec: `${j.spec ?? '—'} ${j.spec_version ?? ''}`.trim(),
    size: kb(statSync(cardPath).size),
    description: len(d.description),
    firstMes: len(d.first_mes),
    greetings: (d.alternate_greetings ?? []).length,
    systemPrompt: len(d.system_prompt),
    postHistory: len(d.post_history_instructions),
    examples: len(d.mes_example),
    lore: book.length,
    loreConstant: book.filter((e) => e.constant).length,
    loreSelective: book.filter((e) => e.selective).length,
    loreRegex: book.filter((e) => e.use_regex || e.extensions?.risu_useRegex).length,
    decorators,
    folders,
    scripts: scripts.length,
    scriptTypes: Object.entries(scriptTypes).map(([k, v]) => `${k}:${v}`).join(' ') || '—',
    triggers: triggers.length,
    lua,
    lowLevelAccess: !!risu.lowLevelAccess,
    backgroundHTML: len(risu.backgroundHTML),
    defaultVariables: (risu.defaultVariables ?? '').split('\n').filter((l) => l.includes('=')).length,
    toggles: len(risu.toggles),
    assets: assets.length,
    schemes: Object.entries(schemes).map(([k, v]) => `${k}:${v}`).join(' ') || '—',
    cbs,
    module: modulePath && existsSync(modulePath) ? kb(statSync(modulePath).size) : '—',
    risuKeys: Object.keys(risu).length,
  };
}

const rows = process.argv.slice(2).map(inventory);
const cols = [
  ['Card', (r) => `${r.name} (\`${r.file}\`)`],
  ['Spec', (r) => r.spec],
  ['Size', (r) => r.size],
  ['Description / first message, chars', (r) => `${r.description} / ${r.firstMes}`],
  ['Alt. greetings', (r) => r.greetings],
  ['System prompt / post-history, chars', (r) => `${r.systemPrompt} / ${r.postHistory}`],
  ['Lorebook entries (constant, selective, regex)', (r) => `${r.lore} (${r.loreConstant}, ${r.loreSelective}, ${r.loreRegex})`],
  ['Entries with @@ decorators', (r) => r.decorators],
  ['Regex scripts (by type)', (r) => `${r.scripts} (${r.scriptTypes})`],
  ['Triggers (Lua)', (r) => `${r.triggers} (${r.lua})`],
  ['lowLevelAccess', (r) => (r.lowLevelAccess ? 'yes' : 'no')],
  ['backgroundHTML, chars', (r) => r.backgroundHTML],
  ['defaultVariables', (r) => r.defaultVariables],
  ['Toggles, chars', (r) => r.toggles],
  ['Assets (URI schemes)', (r) => `${r.assets} (${r.schemes})`],
  ['CBS calls with arguments', (r) => r.cbs],
  ['module.risum', (r) => r.module],
];
const out = ['| Feature | ' + rows.map((r) => r.name).join(' | ') + ' |', '| --- | ' + rows.map(() => '---').join(' | ') + ' |'];
for (const [label, f] of cols.slice(1)) out.push(`| ${label} | ${rows.map((r) => String(f(r)).replace(/\|/g, '\\|')).join(' | ')} |`);
process.stdout.write(out.join('\n') + '\n');
