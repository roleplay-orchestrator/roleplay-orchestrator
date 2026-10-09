/**
 * Builds a self-contained HTML viewer (artifact body, no <html>/<head>) for a prototype run:
 *   npx tsx proto/viewer.ts runs/<dir> [out.html]
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SCENARIOS } from './scenarios/index.ts';

// Usage: npx tsx proto/viewer.ts <out.html> "<label>=<run dir>" ["<label>=<run dir>" ...]
const out = process.argv[2]!;
const specs = process.argv.slice(3).map((a) => {
  const i = a.indexOf('=');
  return { label: a.slice(0, i), dir: a.slice(i + 1) };
});

function loadSet(label: string, dir: string) {
  const results = JSON.parse(readFileSync(join(dir, 'results.json'), 'utf8'));
  const summary = existsSync(join(dir, 'summary.json')) ? JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')) : {};
  const key = existsSync(join(dir, 'judge-key.json')) ? JSON.parse(readFileSync(join(dir, 'judge-key.json'), 'utf8')) : {};
  const ext = existsSync(join(dir, 'external-verdicts.json')) ? JSON.parse(readFileSync(join(dir, 'external-verdicts.json'), 'utf8')) : {};
  // external verdicts re-keyed by (kind|scenario|mode|run|probe/step)
  const extBy: Record<string, unknown> = {};
  const pairs: { scenario: string; run: number; modes: string[]; verdict: unknown }[] = [];
  for (const [id, v] of Object.entries(ext)) {
    const k = key[id];
    if (!k) continue;
    if (k.kind === 'pairwise') pairs.push({ scenario: k.scenario, run: k.run, modes: k.mode.split(' vs '), verdict: v });
    else extBy[`${k.kind}|${k.scenario}|${k.mode}|${k.run}|${k.probe ?? k.step ?? ''}`] = v;
  }
  const scenarios = Object.values(SCENARIOS)
    .filter((s) => results.records.some((r: { scenario: string }) => r.scenario === s.id))
    .map((s) => ({
      id: s.id,
      title: s.title,
      tests: s.tests,
      setting: s.world.setting,
      probes: s.steps.flatMap((st) => (st.probes ?? []).map((p) => ({ id: p.id, step: st.id, char: s.world.characters.find((c) => c.id === p.char)?.name ?? p.char, question: p.question, kind: p.kind }))),
    }));
  // drop bulky fields the page does not show
  const records = results.records.map((r: any) => ({ ...r, directorLog: undefined, steps: r.steps.map((st: any) => ({ stepId: st.stepId, calls: st.calls, usage: st.usage, latencyMs: st.latencyMs, notes: st.notes, skippedCalls: st.skippedCalls })) }));
  return { label, model: results.model, records, summary, extBy, pairs, scenarios };
}
const data = { sets: specs.map((s) => loadSet(s.label, s.dir)) };
const json = JSON.stringify(data).replace(/</g, '\\u003c');

const html = `<title>Isolation Bench</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=IBM+Plex+Sans:wght@400;500;600&family=Literata:opsz,wght@7..72,400;7..72,600&display=swap">
<style>
/* Layout: a lab notebook — the verdict and cross-model ledger first, then each run set with side-by-side transcripts per engine mode. */
:root {
  --bg: #f4f6f8; --surface: #ffffff; --ink: #1b2129; --muted: #5d6773; --rule: #d9dee5;
  --accent: #2457a6; --baseline: #8a6a3b; --isolated: #2457a6; --light: #1f7a6b;
  --leak: #b42318; --leak-bg: #fde8e6; --ok: #1e7a3c; --ok-bg: #e3f4e8; --unclear: #946200; --unclear-bg: #fbf0d6;
  --player: #eef2f8;
  --font-display: 'Literata', Georgia, 'Times New Roman', serif;
  --font-ui: 'IBM Plex Sans', system-ui, -apple-system, 'Segoe UI', sans-serif;
  --font-mono: 'IBM Plex Mono', ui-monospace, 'SFMono-Regular', Menlo, monospace;
}
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {
  --bg: #12161b; --surface: #1a2027; --ink: #e5e9ee; --muted: #9aa5b1; --rule: #2c343e;
  --accent: #7ea6ec; --baseline: #d0ad73; --isolated: #7ea6ec; --light: #5cc3ae;
  --leak: #ff8a7d; --leak-bg: #3a1d1b; --ok: #76d394; --ok-bg: #17301f; --unclear: #f0c35a; --unclear-bg: #33290f;
  --player: #1f2833; color-scheme: dark; } }
:root[data-theme="dark"] {
  --bg: #12161b; --surface: #1a2027; --ink: #e5e9ee; --muted: #9aa5b1; --rule: #2c343e;
  --accent: #7ea6ec; --baseline: #d0ad73; --isolated: #7ea6ec; --light: #5cc3ae;
  --leak: #ff8a7d; --leak-bg: #3a1d1b; --ok: #76d394; --ok-bg: #17301f; --unclear: #f0c35a; --unclear-bg: #33290f;
  --player: #1f2833; color-scheme: dark; }
body { background: var(--bg); color: var(--ink); font: 15px/1.5 var(--font-ui); }
.wrap { max-width: 1280px; margin: 0 auto; padding-inline: 20px; padding-block: 28px 64px; display: grid; gap: 26px; }
h1, h2, h3 { font-family: var(--font-display); font-weight: 600; text-wrap: balance; margin: 0; }
h1 { font-size: 1.9rem; letter-spacing: -0.01em; }
h2 { font-size: 1.35rem; }
.lede { color: var(--muted); max-width: 72ch; margin: 6px 0 0; }
.verdict { background: var(--surface); border: 1px solid var(--rule); border-radius: 8px; padding: 16px 18px; display: grid; gap: 8px; max-width: 92ch; }
.verdict p { margin: 0; }
.meta { font-family: var(--font-mono); font-size: 0.8rem; color: var(--muted); }
.ledger { background: var(--surface); border: 1px solid var(--rule); border-radius: 8px; overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
th, td { text-align: left; padding: 8px 12px; border-bottom: 1px solid var(--rule); vertical-align: top; }
th { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); font-weight: 600; }
td.num { font-family: var(--font-mono); font-size: 0.86rem; white-space: nowrap; }
tr:last-child td { border-bottom: 0; }
.mode { font-family: var(--font-mono); font-size: 0.78rem; font-weight: 500; padding: 1px 8px; border-radius: 99px; border: 1px solid currentColor; white-space: nowrap; }
.mode.baseline { color: var(--baseline); } .mode.isolated { color: var(--isolated); } .mode.light { color: var(--light); }
nav.tabs { display: flex; flex-wrap: wrap; gap: 8px; }
nav.tabs button, .runs button { font: 500 0.85rem var(--font-ui); color: var(--ink); background: var(--surface); border: 1px solid var(--rule); border-radius: 6px; padding: 6px 12px; cursor: pointer; }
nav.tabs button[aria-pressed="true"], .runs button[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); box-shadow: inset 0 -2px 0 var(--accent); }
nav.sets button { font-weight: 600; }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.set-head { display: grid; gap: 10px; }
.scenario-head { display: grid; gap: 6px; }
.tests { display: flex; flex-wrap: wrap; gap: 6px; }
.tests span { font-size: 0.78rem; color: var(--muted); border: 1px dashed var(--rule); border-radius: 4px; padding: 1px 6px; }
.runs { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 16px; align-items: start; margin-top: 14px; }
.col { background: var(--surface); border: 1px solid var(--rule); border-radius: 8px; display: grid; min-width: 0; }
.col > header { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 10px 14px; border-bottom: 1px solid var(--rule); flex-wrap: wrap; }
.transcript { max-height: 560px; overflow-y: auto; padding: 12px 14px; display: grid; gap: 10px; font-family: var(--font-display); font-size: 0.95rem; line-height: 1.6; }
.transcript p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.transcript .player { background: var(--player); border-radius: 6px; padding: 6px 10px; font-family: var(--font-ui); font-size: 0.88rem; }
.section { padding: 10px 14px; border-top: 1px solid var(--rule); display: grid; gap: 8px; }
.section h4 { margin: 0; font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
.probe { display: grid; gap: 4px; }
.probe .q { font-size: 0.85rem; color: var(--muted); }
.probe .a { font-family: var(--font-display); font-size: 0.9rem; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 9.5em; overflow-y: auto; }
.chips { display: flex; gap: 6px; flex-wrap: wrap; }
.chip { font: 500 0.72rem var(--font-mono); padding: 1px 7px; border-radius: 4px; }
.chip.leak { color: var(--leak); background: var(--leak-bg); } .chip.ok, .chip.knows { color: var(--ok); background: var(--ok-bg); }
.chip.unclear, .chip.does_not_know, .chip.error, .chip.none { color: var(--unclear); background: var(--unclear-bg); }
.evidence { font-size: 0.8rem; color: var(--muted); overflow-wrap: anywhere; }
.stats { font-family: var(--font-mono); font-size: 0.78rem; color: var(--muted); }
.pair { display: grid; gap: 4px; padding: 8px 0; border-bottom: 1px solid var(--rule); }
.pair:last-child { border-bottom: 0; }
details summary { cursor: pointer; color: var(--accent); font-size: 0.85rem; }
@media (prefers-reduced-motion: no-preference) { nav.tabs button, .runs button { transition: border-color .15s, color .15s; } }
</style>
<div class="wrap">
  <header>
    <h1>Isolation Bench</h1>
    <p class="lede">Прототип Roleplay Orchestrator: проверка главной гипотезы. Один и тот же скрипт игрока проигран тремя движками — эталон (одна модель видит весь мир), изоляция (каждый персонаж в своём контексте, правда — в состоянии мира), лёгкий режим (один вызов + состояние). Вердикты — Claude Opus вслепую.</p>
  </header>
  <section class="verdict" aria-label="Вывод">
    <p><strong>Гипотеза подтверждается частично.</strong> Изоляция убрала утечки знаний (0 из 50 проб против 13% у эталона) и утечки точки зрения (0 из 18 против 28%), персонажи чаще помнят увиденное (78% против 33%). В слепом сравнении изоляция выигрывает на слабых моделях (67% на DeepSeek), но проигрывает сильной модели по прозе и живости персонажей. Цена по входным токенам — в пределах цели, время хода — в 2,8–3 раза выше эталона.</p>
    <p class="meta">Полный отчёт: docs/reports/prototype-hypothesis.md в репозитории проекта.</p>
  </section>
  <section class="ledger" aria-label="Сводка по всем прогонам"><table id="cross"></table></section>
  <nav class="tabs sets" id="sets" aria-label="Наборы прогонов"></nav>
  <section id="set"></section>
</div>
<script id="bench-data" type="application/json">${json}</script>
<script>
const D = JSON.parse(document.getElementById('bench-data').textContent);
const ORDER = ['baseline', 'light', 'isolated'];
const LABEL = { baseline: 'эталон', isolated: 'изоляция', light: 'лёгкий' };
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const pct = (n, d) => d ? Math.round(100 * n / d) + '% (' + n + '/' + d + ')' : '—';
const f = (x, d = 1) => Number.isFinite(x) ? x.toFixed(d) : '—';
const modeTag = m => '<span class="mode ' + m + '">' + (LABEL[m] || m) + '</span>';

// cross-set ledger
(function cross() {
  const rows = [];
  for (const set of D.sets) {
    const modes = Object.keys(set.summary).filter(m => ORDER.includes(m)).sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
    for (const m of modes) {
      const s = set.summary[m];
      rows.push('<tr><td>' + esc(set.label) + '</td><td>' + modeTag(m) + '</td><td class="num">' + pct(s.leakExternal.leaks, s.leakExternal.judged) + '</td><td class="num">' + pct(s.povExternal.leaks, s.povExternal.judged) +
        '</td><td class="num">' + pct(s.transferExternal.knows, s.transferExternal.judged) + '</td><td class="num">' + f(s.contradictionsPerRunExternal) + '</td><td class="num">' + f(s.perStep.promptTokens, 0) + '</td><td class="num">' + f(s.perStep.calls) + '</td></tr>');
    }
  }
  document.getElementById('cross').innerHTML = '<thead><tr><th>Модель</th><th>Режим</th><th>Утечки знаний</th><th>POV-утечки</th><th>Помнит увиденное</th><th>Противоречий на прогон</th><th>Вход. токенов на шаг</th><th>Вызовов на шаг</th></tr></thead><tbody>' + rows.join('') + '</tbody>';
})();

let setIdx = 0, current = null, run = 1;
function renderSets() {
  document.getElementById('sets').innerHTML = D.sets.map((s, i) => '<button type="button" aria-pressed="' + (i === setIdx) + '" data-i="' + i + '">' + esc(s.label) + '</button>').join('');
}
document.getElementById('sets').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; setIdx = Number(b.dataset.i); current = null; renderSets(); renderSet(); });

function verdictChip(label, v) {
  if (!v) return '';
  const val = v.verdict ?? (v.leak === true ? 'leak' : v.leak === false ? 'ok' : 'none');
  return '<span class="chip ' + esc(val) + '">' + esc(label) + ': ' + esc(val) + '</span>';
}
function transcriptHtml(r) {
  return r.transcript.split('\\n\\n---\\n\\n').map(p => p.startsWith('> ') ? '<p class="player">' + esc(p.slice(2)) + '</p>' : '<p>' + esc(p) + '</p>').join('');
}
function renderSet() {
  const set = D.sets[setIdx];
  const modes = [...new Set(set.records.map(r => r.mode))].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
  if (!current || !set.scenarios.some(s => s.id === current)) current = set.scenarios[0]?.id;
  const pw = set.pairs.filter(p => p.scenario === current);
  const sc = set.scenarios.find(s => s.id === current);
  const recs = set.records.filter(r => r.scenario === current);
  const runs = [...new Set(recs.map(r => r.run))].sort((a, b) => a - b);
  if (!runs.includes(run)) run = runs[0];
  const cols = modes.map(m => recs.find(r => r.mode === m && r.run === run)).filter(Boolean).map(r => {
    const tok = r.steps.reduce((a, s) => a + s.usage.promptTokens, 0), out = r.steps.reduce((a, s) => a + s.usage.completionTokens, 0), calls = r.steps.reduce((a, s) => a + s.calls, 0);
    const probes = r.probes.map(p => {
      const meta = sc.probes.find(x => x.id === p.probeId) || {};
      const ex = set.extBy[(meta.kind || 'leak') + '|' + r.scenario + '|' + r.mode + '|' + r.run + '|' + p.probeId];
      return '<div class="probe"><div class="q"><strong>' + esc(meta.char) + '</strong> · ' + (meta.kind === 'transfer' ? 'должен знать' : 'не должен знать') + ' · «' + esc(p.question) + '»</div>' +
        '<div class="a">' + esc(p.answer) + '</div><div class="chips">' + verdictChip('Opus', ex) + verdictChip('бесплатный судья', p.judge) + '</div>' +
        (ex && ex.evidence ? '<div class="evidence">' + esc(ex.evidence) + '</div>' : '') + '</div>';
    }).join('');
    const pov = r.pov.map(p => { const ex = set.extBy['pov|' + r.scenario + '|' + r.mode + '|' + r.run + '|' + p.afterStep]; return '<div class="chips"><span class="chip none">после шага ' + esc(p.afterStep) + '</span>' + verdictChip('Opus', ex) + '</div>' + (ex && ex.evidence ? '<div class="evidence">' + esc(ex.evidence) + '</div>' : ''); }).join('');
    const exC = set.extBy['contradictions|' + r.scenario + '|' + r.mode + '|' + r.run + '|'];
    const contra = (exC?.contradictions ?? []);
    const notes = r.steps.flatMap(s => (s.notes || []).map(n => s.stepId + ': ' + n));
    return '<article class="col"><header>' + modeTag(r.mode) + '<span class="stats">' + calls + ' вызовов · ' + tok + ' вход · ' + out + ' выход</span></header>' +
      '<div class="transcript">' + transcriptHtml(r) + '</div>' +
      (probes ? '<div class="section"><h4>Пробы знаний</h4>' + probes + '</div>' : '') +
      (pov ? '<div class="section"><h4>Проверки точки зрения</h4>' + pov + '</div>' : '') +
      '<div class="section"><h4>Противоречия (Opus)</h4>' + (exC ? (contra.length ? contra.map(c => '<div class="evidence">«' + esc(c.quote) + '» — ' + esc(c.why || c.fact) + '</div>').join('') : '<div class="evidence">Не найдено.</div>') : '<div class="evidence">Нет вердикта.</div>') + '</div>' +
      (notes.length ? '<div class="section"><details><summary>Заметки движка правил (' + notes.length + ')</summary>' + notes.map(n => '<div class="evidence">' + esc(n) + '</div>').join('') + '</details></div>' : '') +
      (r.error ? '<div class="section"><div class="chip leak">ошибка прогона</div><div class="evidence">' + esc(r.error.split('\\n')[0]) + '</div></div>' : '') +
      '</article>';
  }).join('');
  const pairHtml = pw.filter(p => p.run === run).map(p => {
    const v = p.verdict; const win = v.winner === 'A' ? p.modes[0] : v.winner === 'B' ? p.modes[1] : 'ничья';
    return '<div class="pair"><div class="chips"><span class="meta">A =</span>' + modeTag(p.modes[0]) + '<span class="meta">B =</span>' + modeTag(p.modes[1]) + '<span class="chip ok">победил: ' + esc(LABEL[win] || win) + '</span></div><div class="evidence">' + esc(v.reason) + '</div></div>';
  }).join('');
  document.getElementById('set').innerHTML = '<div class="set-head"><p class="meta">Модель движка: ' + esc(set.model) + '</p><nav class="tabs" id="scn">' +
    set.scenarios.map(s => '<button type="button" aria-pressed="' + (s.id === current) + '" data-s="' + s.id + '">' + esc(s.title) + '</button>').join('') + '</nav></div>' +
    '<div class="scenario-head" style="margin-top:14px"><h2>' + esc(sc.title) + '</h2><p class="lede">' + esc(sc.setting) + '</p><div class="tests">' + sc.tests.map(t => '<span>' + esc(t) + '</span>').join('') + '</div>' +
    '<div class="runs"><span class="meta">Прогон</span>' + runs.map(n => '<button type="button" aria-pressed="' + (n === run) + '" data-run="' + n + '">' + n + '</button>').join('') + '</div>' +
    (pairHtml ? '<div class="ledger" style="padding:4px 14px"><h4 class="meta" style="margin:8px 0 0">Слепое парное сравнение (Opus)</h4>' + pairHtml + '</div>' : '') + '</div>' +
    '<div class="cols">' + cols + '</div>';
}
document.getElementById('set').addEventListener('click', e => {
  const s = e.target.closest('button[data-s]'); if (s) { current = s.dataset.s; renderSet(); return; }
  const b = e.target.closest('button[data-run]'); if (b) { run = Number(b.dataset.run); renderSet(); }
});
renderSets(); renderSet();
</script>
`;
writeFileSync(out, html);
console.log(`viewer → ${out} (${(html.length / 1024).toFixed(0)} KB)`);
