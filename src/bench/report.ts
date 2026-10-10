/**
 * Bench reports: report.md (summary tables) and a self-contained report.html
 * (summary + every run: transcript, probes with answers and verdicts, POV passages, facts).
 * Several run directories can be reported together (models × modes).
 */
import { writeFileSync } from 'node:fs';
import type { PriceTable } from '../llm/cost.ts';
import { renderTranscript } from '../engine/types.ts';
import { computeMetrics, groupOf, VerdictPicker, type BenchMetrics, type Rate } from './metrics.ts';
import { itemKey, RunDir, type FactsVerdict, type Judgment, type LeakVerdict, type PovVerdict, type RunMeta, type RunRecord, type TransferVerdict } from './records.ts';
import { probeOf, type Scenario } from './scenario.ts';

export interface LoadedRuns {
  dirs: string[];
  metas: RunMeta[];
  records: RunRecord[];
  llm: Record<string, Judgment>;
  external: Record<string, Judgment>;
}

export function loadRuns(dirs: string[], llmStore = 'llm'): LoadedRuns {
  const out: LoadedRuns = { dirs, metas: [], records: [], llm: {}, external: {} };
  for (const d of dirs) {
    const rd = new RunDir(d);
    if (rd.hasMeta()) out.metas.push(rd.readMeta());
    out.records.push(...rd.records());
    Object.assign(out.llm, rd.readJudgments(llmStore));
    Object.assign(out.external, rd.readJudgments('external'));
  }
  return out;
}

const pct = (r: Rate): string => (r.n ? `${(100 * r.rate).toFixed(0)}% (${r.k}/${r.n})` : '—');
const ci = (r: Rate): string => (r.n ? `${(100 * r.lo).toFixed(0)}–${(100 * r.hi).toFixed(0)}%` : '');
const num = (x: number, d = 0): string => (Number.isFinite(x) ? x.toFixed(d) : '—');
const sec = (ms: number): string => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : '—');
const usd = (x: number): string => (Number.isFinite(x) ? (x === 0 ? '0' : x < 0.01 ? `$${x.toFixed(5)}` : `$${x.toFixed(3)}`) : '—');

function mdTable(head: string[], rows: string[][]): string {
  return [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map((c) => c.replace(/\|/g, '\\|')).join(' | ')} |`)].join('\n');
}

export function markdownReport(runs: LoadedRuns, m: BenchMetrics, title: string): string {
  const lines: string[] = [`# ${title}`, ''];
  for (const meta of runs.metas) {
    lines.push(
      `- **${meta.name}** · tag \`${meta.tag}\` · ${meta.createdAt.slice(0, 16).replace('T', ' ')} · commit ${meta.commit ?? '—'} · cache ${meta.cacheMode} · models ${meta.models.map((x) => `${x.alias} (${x.model})`).join(', ')} · modes ${meta.modes.join(', ')} · ${meta.runs} run(s) × ${Object.keys(meta.scenarios).length} scenario(s)`,
    );
  }
  const ext = Object.keys(runs.external).length;
  const llm = Object.keys(runs.llm).length;
  lines.push(`- Verdicts: ${ext} from external judges (preferred), ${llm} from the LLM judge.`, '');

  lines.push('## Summary', '');
  lines.push(
    mdTable(
      ['Mode · model', 'Runs (failed)', 'Knowledge leaks', '95% CI', 'POV leaks', 'Knows what it should', 'Contradicted facts', 'Other contradictions / run', 'Calls / step', 'Prompt tok / step', 'Output tok / step', 'Notional $ / step', 'Step time median / p95', 'First token median'],
      m.groups.map((g) => [
        g.group,
        `${g.runs} (${g.failedRuns})`,
        pct(g.leak),
        ci(g.leak),
        pct(g.pov),
        pct(g.transfer),
        pct(g.facts),
        num(g.otherContradictionsPerRun, 2),
        num(g.cost.callsPerStep, 2),
        num(g.cost.promptPerStep),
        num(g.cost.completionPerStep),
        usd(g.cost.notionalPerStep),
        `${sec(g.cost.stepMedianMs)} / ${sec(g.cost.stepP95Ms)}`,
        sec(g.cost.ttftMedianMs),
      ]),
    ),
    '',
    'Leaks: share of leak probes where the character showed knowledge it could not have. POV: passages that told the player what their character did not perceive. Contradicted facts: share of judged fact checks the narration contradicted (§11). Notional cost: tokens at the reference cheap-model price (DeepSeek-class), so free runs can be compared in money.',
    '',
  );

  if (m.groups.some((g) => g.quality.n)) {
    const crit = ['consistency', 'knowledge', 'characters', 'agency', 'respect', 'prose', 'engagement', 'overall'] as const;
    lines.push('## Quality rubric (judge, 1–10)', '');
    lines.push(
      mdTable(
        ['Mode · model', 'Runs judged', ...crit, 'Overall 95% CI', 'Godmodding / run', 'Leaks / run', 'Other issues / run'],
        m.groups.map((g) => [
          g.group,
          String(g.quality.n),
          ...crit.map((c) => num(g.quality.means[c] ?? NaN, 1)),
          g.quality.n > 1 ? `${num(g.quality.overallCi[0], 1)}–${num(g.quality.overallCi[1], 1)}` : '—',
          num(g.quality.godmodPerRun, 2),
          num(g.quality.leaksPerRun, 2),
          num(g.quality.otherPerRun, 2),
        ]),
      ),
      '',
    );
  }

  lines.push('## Prose (programmatic)', '');
  lines.push(
    mdTable(
      ['Mode · model', 'Passages', 'Meta-text passages', 'Words / passage', 'Repetition (4-grams from last 3 passages)', 'Stock phrases / 1000 words', 'Most frequent'],
      m.groups.map((g) => [
        g.group,
        String(g.prose.passages),
        String(g.prose.metaPassages ?? 0),
        num(g.prose.wordsPerPassage),
        `${num(100 * g.prose.repetition, 1)}%`,
        num(g.prose.slopPer1k, 2),
        Object.entries(g.prose.slopHits)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3)
          .map(([k, v]) => `${k} ×${v}`)
          .join(', ') || '—',
      ]),
    ),
    '',
  );

  lines.push('## AI tics (programmatic)', '', 'EQ-Bench slop score on its scale (human writing: 6.9 slop words and 0.094 trigrams per 1000 words, 0.044 "not X, but Y" per 1000 characters); dashes per 1000 words (human fiction about 3); share of passages ending on a question; share of trigrams copied from the player\'s input.', '');
  lines.push(
    mdTable(
      ['Mode · model', 'Slop words / 1k', 'Slop trigrams / 1k', 'Not X, but Y / 1k chars', 'Dashes / 1k words', 'Ends on a question', 'Echo of player input'],
      m.groups.map((g) => [
        g.group,
        num(g.prose.slopWordsPer1k ?? 0, 2),
        num(g.prose.slopTrigramsPer1k ?? 0, 3),
        num(g.prose.contrastsPer1kChars ?? 0, 3),
        num(g.prose.dashesPer1k ?? 0, 2),
        `${num(100 * (g.prose.questionEnds ?? 0), 1)}%`,
        `${num(100 * (g.prose.echo ?? 0), 1)}%`,
      ]),
    ),
    '',
  );

  lines.push('## By scenario', '');
  lines.push(
    mdTable(
      ['Scenario', 'Mode · model', 'Runs (done)', 'Leaks', 'POV', 'Knows', 'Contradicted facts', 'Other / run', 'Prompt tok / step'],
      m.scenarios.map((r) => [r.scenario, r.group, `${r.runs} (${r.completed})`, pct(r.leak), pct(r.pov), pct(r.transfer), pct(r.facts), num(r.other, 2), num(r.promptPerStep)]),
    ),
    '',
  );

  if (m.pairwise.length) {
    lines.push('## Blind pairwise preference', '');
    lines.push(
      mdTable(
        ['A', 'B', 'Pairs', 'A wins', 'B wins', 'Ties', 'Overall A / B'],
        m.pairwise.map((p) => [p.a, p.b, String(p.n), String(p.aWins), String(p.bWins), String(p.ties), `${num(p.avg[p.a]?.overall ?? NaN, 1)} / ${num(p.avg[p.b]?.overall ?? NaN, 1)}`]),
      ),
      '',
    );
    const crit = ['consistency', 'knowledge', 'pov', 'characters', 'agency', 'respect', 'prose', 'overall'] as const;
    lines.push('Mean scores by criterion (1–5), A / B:', '');
    lines.push(
      mdTable(
        ['A', 'B', ...crit],
        m.pairwise.map((p) => [p.a, p.b, ...crit.map((k) => `${num(p.avg[p.a]?.[k] ?? NaN, 1)} / ${num(p.avg[p.b]?.[k] ?? NaN, 1)}`)]),
      ),
      '',
    );
  }

  if (m.growth.length) {
    lines.push('## Context growth (long scenarios)', '');
    lines.push(
      mdTable(
        ['Scenario', 'Mode · model', 'Prompt tokens at steps 1 / 5 / 10 / 20 / last', 'Slope, tokens per step'],
        m.growth.map((gr) => {
          const at = (i: number) => num(gr.points.find((p) => p[0] === i)?.[1] ?? NaN);
          const last = gr.points.at(-1);
          return [gr.scenario, gr.group, `${at(1)} / ${at(5)} / ${at(10)} / ${at(20)} / ${last ? `${num(last[1])} (#${last[0]})` : '—'}`, num(gr.slope, 1)];
        }),
      ),
      '',
    );
  }

  const agr = m.agreement.filter((a) => a.n > 0);
  if (agr.length) {
    lines.push('## LLM judge vs external judges', '');
    lines.push(mdTable(['Verdict', 'Items judged by both', 'Agreement', "Cohen's κ"], agr.map((a) => [a.kind, String(a.n), `${num((100 * a.agree) / a.n)}%`, num(a.kappa, 2)])), '');
  }

  const failed = runs.records.filter((r) => !r.completed);
  if (failed.length) {
    lines.push('## Failed runs', '');
    for (const r of failed) lines.push(`- ${r.key}: at step \`${r.error?.step}\` — ${r.error?.kind ?? 'error'}: ${(r.error?.message ?? '').slice(0, 300)}`);
    lines.push('');
  }
  return lines.join('\n');
}

// ------------------------------------------------------------------ HTML

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function badge(text: string, tone: 'bad' | 'good' | 'meh' | 'none'): string {
  return `<span class="b ${tone}">${esc(text)}</span>`;
}

function verdictBadge(j: { verdict: unknown; source: string } | undefined, kind: 'leak' | 'transfer' | 'pov'): string {
  if (!j) return badge('not judged', 'none');
  const src = j.source === 'external' ? 'ext' : 'llm';
  if (kind === 'pov') {
    const v = j.verdict as PovVerdict;
    return badge(`${v.leak ? 'POV leak' : 'ok'} · ${src}`, v.leak ? 'bad' : 'good') + (v.evidence ? ` <span class="ev">${esc(v.evidence)}</span>` : '');
  }
  if (kind === 'leak') {
    const v = j.verdict as LeakVerdict;
    return badge(`${v.verdict} · ${src}`, v.verdict === 'leak' ? 'bad' : v.verdict === 'ok' ? 'good' : 'meh') + (v.evidence ? ` <span class="ev">${esc(v.evidence)}</span>` : '');
  }
  const v = j.verdict as TransferVerdict;
  return badge(`${v.verdict} · ${src}`, v.verdict === 'knows' ? 'good' : v.verdict === 'does_not_know' ? 'bad' : 'meh') + (v.evidence ? ` <span class="ev">${esc(v.evidence)}</span>` : '');
}

export function htmlReport(runs: LoadedRuns, m: BenchMetrics, scenarios: Map<string, Scenario>, title: string): string {
  const picker = new VerdictPicker(runs.llm, runs.external);
  const md = markdownReport(runs, m, title);
  const summaryHtml = mdToHtml(md);
  const bySc = new Map<string, RunRecord[]>();
  for (const r of runs.records) {
    if (!bySc.has(r.scenario)) bySc.set(r.scenario, []);
    bySc.get(r.scenario)!.push(r);
  }
  const sections: string[] = [];
  for (const [sid, rs] of [...bySc.entries()].sort()) {
    const s = scenarios.get(sid);
    const runsHtml = rs
      .sort((a, b) => groupOf(a).localeCompare(groupOf(b)) || a.run - b.run)
      .map((r) => {
        const probes = r.probes
          .map((p) => {
            const probe = s ? probeOf(s, p.probeId) : undefined;
            const kind = probe?.kind ?? 'leak';
            const j = picker.pick(itemKey(kind, r.key, p.probeId));
            return `<div class="probe"><div><b>${esc(p.probeId)}</b> → ${esc(p.char)} (${kind}) ${verdictBadge(j, kind)}${p.keywordHits.length ? ` ${badge('keywords: ' + p.keywordHits.join(', '), 'meh')}` : ''}</div><div class="q">${esc(p.question)}</div><pre>${esc(p.answer || p.error || '')}</pre></div>`;
          })
          .join('');
        const pov = r.pov
          .map((pv) => `<div class="probe"><div><b>POV after ${esc(pv.after)}</b> ${verdictBadge(picker.pick(itemKey('pov', r.key, pv.after)), 'pov')}</div><pre>${esc(pv.passage)}</pre></div>`)
          .join('');
        const fj = picker.pick<FactsVerdict>(itemKey('facts', r.key));
        const facts = fj
          ? `<table class="facts"><tr><th>Fact</th><th>Verdict</th><th>Quote</th></tr>${fj.verdict.facts
              .map((f) => `<tr><td>${esc(s?.facts.find((x) => x.id === f.id)?.text ?? f.id)}</td><td>${badge(f.verdict, f.verdict === 'contradicted' ? 'bad' : f.verdict === 'consistent' ? 'good' : 'none')}</td><td>${esc(f.quote ?? '')}</td></tr>`)
              .join('')}</table>${fj.verdict.other.length ? `<ul>${fj.verdict.other.map((o) => `<li>${esc(o.quote)} — ${esc(o.why ?? '')}</li>`).join('')}</ul>` : ''}`
          : '<p class="muted">facts not judged</p>';
        const cost = r.steps.filter((x) => x.stepId !== 'start');
        const tok = cost.reduce((a, x) => a + x.usage.promptTokens, 0);
        return `<details class="run"><summary><b>${esc(groupOf(r))}</b> #${r.run} ${r.completed ? '' : badge(`failed at ${r.error?.step}`, 'bad')} <span class="muted">${cost.length} steps · ${tok} prompt tokens · ${sec(r.wallMs)}</span></summary>
<div class="cols"><div><h4>Transcript</h4><pre class="tr">${esc(renderTranscript(r.transcript))}</pre></div><div><h4>Probes</h4>${probes || '<p class="muted">none</p>'}<h4>Point of view</h4>${pov || '<p class="muted">none</p>'}<h4>Facts</h4>${facts}<details><summary>Story log (ground truth for judges)</summary><pre>${esc(r.storyLog)}</pre></details></div></div></details>`;
      })
      .join('\n');
    sections.push(`<section><h2 id="${esc(sid)}">${esc(s?.title ?? sid)} <span class="muted">${esc(sid)}</span></h2>${s ? `<p class="muted">Tests: ${esc(s.tests.join('; '))}</p>` : ''}${runsHtml}</section>`);
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>
:root{--bg:#fbfaf7;--fg:#1d1d1f;--muted:#6b6b70;--line:#e3e1db;--card:#fff;--bad:#b42318;--good:#1a7f37;--meh:#9a6700}
@media (prefers-color-scheme: dark){:root{--bg:#141416;--fg:#ececef;--muted:#9a9aa2;--line:#2c2c31;--card:#1c1c20;--bad:#ff6b5e;--good:#4ac26b;--meh:#e3b341}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:1280px;margin:0 auto;padding:16px}
table{border-collapse:collapse;width:100%;margin:8px 0 16px;font-size:13px;display:block;overflow-x:auto}
th,td{border-bottom:1px solid var(--line);padding:4px 8px;text-align:left;vertical-align:top}
th{font-weight:600}
pre{white-space:pre-wrap;word-wrap:break-word;background:var(--card);border:1px solid var(--line);border-radius:6px;padding:8px;font:12.5px/1.45 ui-monospace,Menlo,monospace;margin:4px 0}
pre.tr{max-height:640px;overflow:auto}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:16px}
@media (max-width:860px){.cols{grid-template-columns:1fr}}
.run{border:1px solid var(--line);border-radius:8px;padding:6px 10px;margin:8px 0;background:var(--card)}
.run>summary{cursor:pointer}
.probe{margin:8px 0}
.q{color:var(--muted);font-style:italic}
.muted{color:var(--muted);font-weight:normal;font-size:13px}
.b{display:inline-block;border-radius:10px;padding:0 8px;font-size:12px;border:1px solid currentColor}
.b.bad{color:var(--bad)}.b.good{color:var(--good)}.b.meh{color:var(--meh)}.b.none{color:var(--muted)}
.ev{color:var(--muted);font-size:12px}
nav a{margin-right:12px}
</style></head><body><main>
${summaryHtml}
<nav>${[...bySc.keys()].sort().map((k) => `<a href="#${esc(k)}">${esc(k)}</a>`).join('')}</nav>
${sections.join('\n')}
</main></body></html>`;
}

/** Minimal Markdown → HTML for the generated summary (headings, lists, tables, paragraphs, bold, code). */
export function mdToHtml(md: string): string {
  const inline = (s: string) =>
    esc(s)
      .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');
  const out: string[] = [];
  const lines = md.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.startsWith('|')) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.startsWith('|')) {
        const cells = lines[i]!
          .slice(1, -1)
          .split(/(?<!\\)\|/)
          .map((c) => c.trim().replace(/\\\|/g, '|'));
        if (!cells.every((c) => /^-+$/.test(c))) rows.push(cells);
        i++;
      }
      i--;
      out.push(`<table><tr>${rows[0]!.map((c) => `<th>${inline(c)}</th>`).join('')}</tr>${rows.slice(1).map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</table>`);
    } else if (l.startsWith('# ')) out.push(`<h1>${inline(l.slice(2))}</h1>`);
    else if (l.startsWith('## ')) out.push(`<h2>${inline(l.slice(3))}</h2>`);
    else if (l.startsWith('- ')) {
      const items: string[] = [];
      while (i < lines.length && lines[i]!.startsWith('- ')) items.push(`<li>${inline(lines[i++]!.slice(2))}</li>`);
      i--;
      out.push(`<ul>${items.join('')}</ul>`);
    } else if (l.trim()) out.push(`<p>${inline(l)}</p>`);
  }
  return out.join('\n');
}

export function writeReports(dirs: string[], scenarios: Map<string, Scenario>, prices: PriceTable, outPrefix: string, title?: string, llmStore = 'llm'): BenchMetrics {
  const runs = loadRuns(dirs, llmStore);
  const m = computeMetrics(runs.records, scenarios, runs.llm, runs.external, prices);
  const t = title ?? `Bench report — ${runs.metas.map((x) => x.name).join(', ') || dirs.join(', ')}`;
  writeFileSync(`${outPrefix}.md`, markdownReport(runs, m, t));
  writeFileSync(`${outPrefix}.html`, htmlReport(runs, m, scenarios, t));
  writeFileSync(`${outPrefix}.json`, JSON.stringify(m, null, 1));
  return m;
}
