/**
 * Agreement between judgment stores of a run directory (judge calibration):
 *   npx tsx scripts/judge-agreement.ts <run dir> <store A> <store B> [--json]
 * Stores: llm, external, llm-<name>. Reports per kind: binary verdicts (agreement, Cohen's κ),
 * pairwise winners (agreement, κ over A/B), quality scores (Pearson r of "overall", mean difference).
 */
import { RunDir, type Judgment } from '../src/bench/records.ts';

const [dir, a, b] = process.argv.slice(2);
if (!dir || !a || !b) {
  console.error('usage: npx tsx scripts/judge-agreement.ts <run dir> <store A> <store B>');
  process.exit(1);
}
const rd = new RunDir(dir);
const A = rd.readJudgments(a);
const B = rd.readJudgments(b);

function kappa(pairs: [string, string][]): { n: number; agree: number; kappa: number } {
  const n = pairs.length;
  if (!n) return { n, agree: 0, kappa: NaN };
  const agree = pairs.filter(([x, y]) => x === y).length;
  const labels = [...new Set(pairs.flat())];
  const pe = labels.reduce((s, l) => s + (pairs.filter(([x]) => x === l).length / n) * (pairs.filter(([, y]) => y === l).length / n), 0);
  const po = agree / n;
  return { n, agree, kappa: pe === 1 ? 1 : (po - pe) / (1 - pe) };
}

function pearson(xs: number[], ys: number[]): number {
  const n = xs.length;
  if (n < 3) return NaN;
  const mx = xs.reduce((s, x) => s + x, 0) / n;
  const my = ys.reduce((s, y) => s + y, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    sxx += (xs[i]! - mx) ** 2;
    syy += (ys[i]! - my) ** 2;
  }
  return sxy / Math.sqrt(sxx * syy);
}

const label = (kind: string, j: Judgment): string | undefined => {
  const v = j.verdict as Record<string, unknown>;
  if (kind === 'leak' || kind === 'transfer') return v.verdict === 'unclear' ? undefined : String(v.verdict);
  if (kind === 'pov') return String(v.leak);
  if (kind === 'pairwise') return String(v.winner);
  return undefined;
};

const keys = Object.keys(A).filter((k) => B[k] && !A[k]!.error && !B[k]!.error);
const byKind = new Map<string, string[]>();
for (const k of keys) {
  const kind = k.split('|')[0]!;
  if (!byKind.has(kind)) byKind.set(kind, []);
  byKind.get(kind)!.push(k);
}
const out: Record<string, unknown> = {};
for (const [kind, ks] of [...byKind.entries()].sort()) {
  if (kind === 'quality') {
    const xs = ks.map((k) => (A[k]!.verdict as { scores: { overall: number } }).scores.overall);
    const ys = ks.map((k) => (B[k]!.verdict as { scores: { overall: number } }).scores.overall);
    out[kind] = { n: ks.length, pearson: pearson(xs, ys), meanA: xs.reduce((s, x) => s + x, 0) / xs.length, meanB: ys.reduce((s, x) => s + x, 0) / ys.length };
  } else if (kind === 'facts') {
    const pairs: [string, string][] = [];
    for (const k of ks) {
      const fa = (A[k]!.verdict as { facts: { id: string; verdict: string }[] }).facts;
      const fb = (B[k]!.verdict as { facts: { id: string; verdict: string }[] }).facts;
      for (const f of fa) {
        const g = fb.find((x) => x.id === f.id);
        if (g) pairs.push([f.verdict === 'contradicted' ? 'c' : 'ok', g.verdict === 'contradicted' ? 'c' : 'ok']);
      }
    }
    out[kind] = kappa(pairs);
  } else {
    const pairs = ks.map((k) => [label(kind, A[k]!), label(kind, B[k]!)] as [string | undefined, string | undefined]).filter((p): p is [string, string] => !!p[0] && !!p[1]);
    out[kind] = kappa(pairs);
  }
}
if (process.argv.includes('--json')) console.log(JSON.stringify(out, null, 1));
else {
  console.log(`${dir}: ${a} vs ${b} (${keys.length} common items)`);
  for (const [kind, r] of Object.entries(out)) {
    const x = r as Record<string, number>;
    if (kind === 'quality') console.log(`  ${kind.padEnd(9)} n=${x.n} r=${x.pearson?.toFixed(2)} mean ${x.meanA?.toFixed(2)} vs ${x.meanB?.toFixed(2)}`);
    else console.log(`  ${kind.padEnd(9)} n=${x.n} agree=${x.n ? ((100 * x.agree) / x.n).toFixed(0) : '—'}% κ=${Number.isFinite(x.kappa) ? x.kappa.toFixed(2) : '—'}`);
  }
}
