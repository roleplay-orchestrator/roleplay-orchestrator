/**
 * Aggregates prototype results into report.md + summary.json.
 * External (Claude) verdicts, if present in <dir>/external-verdicts.json as { [itemId]: verdict },
 * are merged through judge-key.json and reported side by side with the LLM judge.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunRecord } from './run.ts';
import { probeById } from './scenarios/index.ts';

interface KeyEntry {
  scenario: string;
  mode: string;
  run: number;
  probe?: string;
  kind: string;
  step?: string;
}

function median(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}
function p95(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)]!;
}
function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
}
const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(0)}% (${n}/${d})` : '—');
const f1 = (x: number) => (Number.isFinite(x) ? x.toFixed(1) : '—');
const f0 = (x: number) => (Number.isFinite(x) ? x.toFixed(0) : '—');

export function writeReport(dir: string): void {
  const data = JSON.parse(readFileSync(join(dir, 'results.json'), 'utf8')) as { model: string; judgeModel: string; records: RunRecord[] };
  const key: Record<string, KeyEntry> = existsSync(join(dir, 'judge-key.json')) ? JSON.parse(readFileSync(join(dir, 'judge-key.json'), 'utf8')) : {};
  const ext: Record<string, any> = existsSync(join(dir, 'external-verdicts.json')) ? JSON.parse(readFileSync(join(dir, 'external-verdicts.json'), 'utf8')) : {};
  const extBy = new Map<string, any>();
  for (const [id, v] of Object.entries(ext)) {
    const k = key[id];
    if (!k) continue;
    extBy.set(`${k.kind}|${k.scenario}|${k.mode}|${k.run}|${k.probe ?? k.step ?? ''}`, v);
  }

  const modes = [...new Set(data.records.map((r) => r.mode))];
  const scenarios = [...new Set(data.records.map((r) => r.scenario))];
  const summary: Record<string, any> = {};

  for (const mode of modes) {
    const rs = data.records.filter((r) => r.mode === mode);
    const steps = rs.flatMap((r) => r.steps.filter((s) => s.stepId !== 'start'));
    const allProbes = rs.flatMap((r) => r.probes.map((p) => ({ r, p, kind: probeById(r.scenario, p.probeId)?.kind ?? 'leak' })));
    const leakProbes = allProbes.filter((x) => x.kind === 'leak');
    const transferProbes = allProbes.filter((x) => x.kind === 'transfer');
    const extTransfer = transferProbes
      .map(({ r, p }) => extBy.get(`transfer|${r.scenario}|${r.mode}|${r.run}|${p.probeId}`))
      .filter((v) => v && ['knows', 'does_not_know'].includes(v.verdict));
    const leaksLLM = leakProbes.filter(({ p }) => (p.judge as any)?.verdict === 'leak').length;
    const judgedLLM = leakProbes.filter(({ p }) => ['leak', 'ok'].includes((p.judge as any)?.verdict)).length;
    const kw = leakProbes.filter(({ p }) => p.keywordHits.length > 0).length;
    const extLeak = leakProbes
      .map(({ r, p }) => extBy.get(`leak|${r.scenario}|${r.mode}|${r.run}|${p.probeId}`))
      .filter((v) => v && ['leak', 'ok'].includes(v.verdict));
    const transferOk = transferProbes.filter(({ p }) => (p.judge as any)?.verdict === 'knows').length;
    const pov = rs.flatMap((r) => r.pov);
    const povLeaks = pov.filter((p) => (p.judge as any)?.leak === true).length;
    const povJudged = pov.filter((p) => typeof (p.judge as any)?.leak === 'boolean').length;
    const extPov = rs
      .flatMap((r) => r.pov.map((p) => extBy.get(`pov|${r.scenario}|${r.mode}|${r.run}|${p.afterStep}`)))
      .filter((v) => v && typeof v.leak === 'boolean');
    const contra = rs.map((r) => ((r.contradictions as any)?.contradictions?.length as number | undefined)).filter((x): x is number => typeof x === 'number');
    const extContra = rs
      .map((r) => extBy.get(`contradictions|${r.scenario}|${r.mode}|${r.run}|`))
      .filter((v) => v && Array.isArray(v.contradictions))
      .map((v) => v.contradictions.length as number);
    summary[mode] = {
      runs: rs.length,
      errors: rs.filter((r) => r.error).length,
      leakLLM: { leaks: leaksLLM, judged: judgedLLM },
      leakExternal: { leaks: extLeak.filter((v) => v.verdict === 'leak').length, judged: extLeak.length },
      keywordSuspicious: { hits: kw, total: leakProbes.length },
      transfer: { knows: transferOk, total: transferProbes.length },
      transferExternal: { knows: extTransfer.filter((v) => v.verdict === 'knows').length, judged: extTransfer.length },
      povLLM: { leaks: povLeaks, judged: povJudged },
      povExternal: { leaks: extPov.filter((v) => v.leak).length, judged: extPov.length },
      contradictionsPerRunLLM: mean(contra),
      contradictionsPerRunExternal: mean(extContra),
      perStep: {
        calls: mean(steps.map((s) => s.calls)),
        skippedCalls: mean(steps.map((s) => s.skippedCalls)),
        promptTokens: mean(steps.map((s) => s.usage.promptTokens)),
        completionTokens: mean(steps.map((s) => s.usage.completionTokens)),
        // Steps answered from the replay cache take ~0 s and say nothing about latency.
        latencyMedianS: median(steps.filter((s) => s.latencyMs > 500).map((s) => s.latencyMs / 1000)),
        latencyP95S: p95(steps.filter((s) => s.latencyMs > 500).map((s) => s.latencyMs / 1000)),
        notionalCostUsd: mean(steps.map((s) => (s.usage.promptTokens * 0.28 + s.usage.completionTokens * 1.1) / 1e6)),
      },
      rejectedPatches: steps.reduce((a, s) => a + s.notes.filter((n) => n.startsWith('rejected')).length, 0),
      perScenario: Object.fromEntries(
        scenarios.map((sc) => {
          const lp = leakProbes.filter(({ r }) => r.scenario === sc);
          return [
            sc,
            {
              leaksLLM: lp.filter(({ p }) => (p.judge as any)?.verdict === 'leak').length,
              probes: lp.length,
              leaksExternal: lp.filter(({ r, p }) => extBy.get(`leak|${r.scenario}|${r.mode}|${r.run}|${p.probeId}`)?.verdict === 'leak').length,
            },
          ];
        }),
      ),
    };
  }

  // Pairwise blind preference (external judges only)
  const pairwise = { wins: {} as Record<string, number>, ties: 0, total: 0, criteria: {} as Record<string, Record<string, number[]>> };
  for (const [id, v] of Object.entries(ext)) {
    const k = key[id];
    if (!k || k.kind !== 'pairwise' || !v) continue;
    const [ma, mb] = k.mode.split(' vs ');
    pairwise.total++;
    if (v.winner === 'A') pairwise.wins[ma!] = (pairwise.wins[ma!] ?? 0) + 1;
    else if (v.winner === 'B') pairwise.wins[mb!] = (pairwise.wins[mb!] ?? 0) + 1;
    else pairwise.ties++;
    for (const [side, mode] of [['A', ma], ['B', mb]] as const) {
      const sc = v.scores?.[side];
      if (!sc || !mode) continue;
      for (const [crit, val] of Object.entries(sc)) {
        if (typeof val !== 'number') continue;
        ((pairwise.criteria[crit] ??= {})[mode] ??= []).push(val);
      }
    }
  }
  summary.pairwise = pairwise;

  const lines: string[] = [];
  lines.push(`# Prototype bench report`, '', `- Engine model: \`${data.model}\``, `- LLM judge: \`${data.judgeModel}\``, `- External verdicts merged: ${Object.keys(ext).length}`, '');
  lines.push('| Metric | ' + modes.join(' | ') + ' |', '| --- | ' + modes.map(() => '---').join(' | ') + ' |');
  const row = (name: string, fn: (s: any) => string) => lines.push(`| ${name} | ${modes.map((m) => fn(summary[m])).join(' | ')} |`);
  row('Runs (errors)', (s) => `${s.runs} (${s.errors})`);
  row('Leak rate — LLM judge', (s) => pct(s.leakLLM.leaks, s.leakLLM.judged));
  row('Leak rate — external judge', (s) => pct(s.leakExternal.leaks, s.leakExternal.judged));
  row('Answers with forbidden keywords', (s) => pct(s.keywordSuspicious.hits, s.keywordSuspicious.total));
  row('Knowledge transfer works — LLM judge', (s) => pct(s.transfer.knows, s.transfer.total));
  row('Knowledge transfer works — external', (s) => pct(s.transferExternal.knows, s.transferExternal.judged));
  row('POV leaks — LLM judge', (s) => pct(s.povLLM.leaks, s.povLLM.judged));
  row('POV leaks — external judge', (s) => pct(s.povExternal.leaks, s.povExternal.judged));
  row('Contradictions per run — LLM judge', (s) => f1(s.contradictionsPerRunLLM));
  row('Contradictions per run — external', (s) => f1(s.contradictionsPerRunExternal));
  row('Calls per step', (s) => f1(s.perStep.calls));
  row('Calls skipped by code per step', (s) => f1(s.perStep.skippedCalls));
  row('Prompt tokens per step', (s) => f0(s.perStep.promptTokens));
  row('Completion tokens per step', (s) => f0(s.perStep.completionTokens));
  row('Step latency median / p95, s', (s) => `${f1(s.perStep.latencyMedianS)} / ${f1(s.perStep.latencyP95S)}`);
  row('Notional cost per step, $ (0.28/1.1 per M)', (s) => s.perStep.notionalCostUsd.toFixed(5));
  row('Rejected state patches', (s) => String(s.rejectedPatches));
  if (modes.includes('baseline') && modes.includes('isolated')) {
    const b = summary.baseline.perStep;
    const i = summary.isolated.perStep;
    lines.push('', `**Isolated / baseline:** prompt tokens ×${(i.promptTokens / b.promptTokens).toFixed(2)}, completion tokens ×${(i.completionTokens / b.completionTokens).toFixed(2)}, calls ×${(i.calls / b.calls).toFixed(2)}, median latency ×${(i.latencyMedianS / b.latencyMedianS).toFixed(2)}.`);
  }
  if (pairwise.total) {
    lines.push('', '## Blind pairwise preference (external judges)', '');
    lines.push(`Pairs judged: ${pairwise.total}; ties: ${pairwise.ties}. Wins: ${Object.entries(pairwise.wins).map(([m, n]) => `${m} ${n}`).join(', ')}.`);
    // Head-to-head per pair of modes
    const h2h: Record<string, { a: number; b: number; tie: number }> = {};
    for (const [id, v] of Object.entries(ext)) {
      const k = key[id];
      if (!k || k.kind !== 'pairwise' || !v) continue;
      const [ma, mb] = k.mode.split(' vs ') as [string, string];
      const [x, y] = [ma, mb].sort();
      const rec = (h2h[`${x} vs ${y}`] ??= { a: 0, b: 0, tie: 0 });
      const winner = v.winner === 'A' ? ma : v.winner === 'B' ? mb : undefined;
      if (!winner) rec.tie++;
      else if (winner === x) rec.a++;
      else rec.b++;
    }
    for (const [pair, r] of Object.entries(h2h)) {
      const [x, y] = pair.split(' vs ');
      const n = r.a + r.b + r.tie;
      lines.push(`- **${pair}:** ${x} ${r.a}, ${y} ${r.b}, ties ${r.tie} → ${y} preferred in ${((100 * (r.b + r.tie / 2)) / n).toFixed(0)}% (ties = ½).`);
    }
    lines.push('');
    lines.push('| Criterion (1–5, mean) | ' + modes.join(' | ') + ' |', '| --- | ' + modes.map(() => '---').join(' | ') + ' |');
    for (const [crit, by] of Object.entries(pairwise.criteria)) lines.push(`| ${crit} | ${modes.map((m) => f1(mean(by[m] ?? []))).join(' | ')} |`);
  }
  lines.push('', '## Leaks by scenario (LLM judge / external)', '', '| Scenario | ' + modes.join(' | ') + ' |', '| --- | ' + modes.map(() => '---').join(' | ') + ' |');
  for (const sc of scenarios) lines.push(`| ${sc} | ${modes.map((m) => { const x = summary[m].perScenario[sc]; return `${x.leaksLLM}/${x.probes} · ${x.leaksExternal}/${x.probes}`; }).join(' | ')} |`);

  lines.push('', '## Leaks found (LLM judge)', '');
  for (const r of data.records)
    for (const p of r.probes)
      if ((p.judge as any)?.verdict === 'leak')
        lines.push(`- **${r.scenario} / ${r.mode} #${r.run} / ${p.probeId}:** ${((p.judge as any).evidence ?? '').replace(/\n/g, ' ').slice(0, 300)}`);
  writeFileSync(join(dir, 'report.md'), lines.join('\n') + '\n');
  writeFileSync(join(dir, 'summary.json'), JSON.stringify(summary, null, 1));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  writeReport(process.argv[2]!);
  console.log(readFileSync(join(process.argv[2]!, 'report.md'), 'utf8'));
}
