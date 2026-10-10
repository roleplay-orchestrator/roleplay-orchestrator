import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Config } from '../src/config/config.ts';
import '../src/engine/baseline.ts';
import '../proto/register.ts';
import { LLMClient } from '../src/llm/client.ts';
import { ResponseCache } from '../src/llm/cache.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { parseArgs } from '../src/bench/cli.ts';
import { judgeWithLLM, mergeExternal, SCHEMAS, writePackets } from '../src/bench/judges.ts';
import { z } from 'zod';
import { computeMetrics } from '../src/bench/metrics.ts';
import { RunDir, type RunRecord } from '../src/bench/records.ts';
import { runBench } from '../src/bench/runner.ts';
import { loadScenarios, type Scenario } from '../src/bench/scenario.ts';
import { FakeLLM, type FakeRequest, type FakeReply } from './helpers/fake-llm.ts';

const prompts = PromptLibrary.load('prompts');
const scenarios = loadScenarios('scenarios');
const s4 = scenarios.find((s) => s.id === 's4-item-transfer')!;
const byId = new Map<string, Scenario>(scenarios.map((s) => [s.id, s]));

/** Answers any engine call: valid JSON for the arbiter and characters, prose for the rest. */
function engineReply(req: FakeRequest, n: number): FakeReply {
  const text = req.body.messages.map((m: { content: string }) => m.content).join('\n');
  const usage = { prompt_tokens: 50 + (n % 7), completion_tokens: 10 };
  const json = req.body.response_format || /Respond with JSON only|Output JSON only|Reply with JSON only/.test(text);
  const content = json
    ? JSON.stringify({ events: [{ kind: 'speech', text: `Line ${n}.` }], thought: `Thought ${n}.`, speech: `Words ${n}.`, narration: `Scene ${n}.`, effects: [] })
    : `Passage ${n}: the rain keeps falling.`;
  if (req.body.stream) return { kind: 'sse', chunks: [{ content }], usage };
  return { kind: 'json', content, usage };
}

/** Answers judge prompts with a schema-valid verdict for each kind. */
function judgeReply(req: FakeRequest): FakeReply {
  const p = req.body.messages.at(-1).content as string;
  let v: unknown;
  if (/Rate each criterion from 1/.test(p)) {
    v = { scores: { consistency: 7, knowledge: 6, characters: 7, agency: 5, respect: 8, prose: 6, engagement: 6, overall: 6 }, godmodding: ['He nods.'], leaks: [], other: null, best: 'x', summary: 'ok' };
  } else if (/Transcript A:|Session A:/.test(p)) {
    const s = { consistency: 4, knowledge: 4, pov: 4, characters: 3, prose: 3, overall: 4 };
    v = { winner: 'A', scores: { A: s, B: { ...s, overall: 2 } }, reason: 'A is better.' };
  } else if (/"facts"\s*:/.test(p)) v = { facts: [{ id: 'f1', verdict: 'consistent' }, { id: 'f2', verdict: 'contradicted', quote: 'x' }], other: [] };
  else if (/"leak"\s*:\s*true/.test(p) || /"leak":true\|false/.test(p) || /\{"leak"/.test(p)) v = { leak: false, evidence: null };
  else if (/does_not_know/.test(p)) v = { verdict: 'knows', evidence: 'said so', confidence: 0.9 };
  else v = { verdict: 'ok', evidence: null, confidence: 0.8 };
  return { kind: 'json', content: JSON.stringify(v) };
}

function strip(r: RunRecord): unknown {
  // Timing differs between live and replay; everything else must be identical.
  return JSON.parse(
    JSON.stringify({ ...r, startedAt: 0, wallMs: 0 }, (k, v) => (k === 'latencyMs' || k === 'ttftMs' ? undefined : v)),
  );
}

describe('verdict schemas', () => {
  it('convert to JSON Schema (models with response_format=json_schema need it)', () => {
    for (const [kind, schema] of Object.entries(SCHEMAS)) expect(() => z.toJSONSchema(schema), kind).not.toThrow();
  });
});

describe('cli args', () => {
  it('parses options, flags and positionals', () => {
    const a = parseArgs(['run', '--modes', 'a,b', '--resume', '--runs=2', 'x', '--judge'], ['resume', 'judge']);
    expect(a._).toEqual(['run', 'x']);
    expect(a.opts).toEqual({ modes: 'a,b', resume: true, runs: '2', judge: true });
  });
});

describe('bench: record → replay without the API', () => {
  let fake: FakeLLM | undefined;
  afterEach(async () => {
    await fake?.stop();
    fake = undefined;
  });

  it('a recorded run replays with zero requests and identical results', async () => {
    fake = new FakeLLM(engineReply);
    const url = await fake.start();
    const tmp = mkdtempSync(join(tmpdir(), 'ro-bench-'));
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const modes = ['baseline', 'baseline-lore', 'proto-isolated', 'proto-light'];
    const opts = { scenarios: [s4], modes, models: ['ds-flash'], runs: 2, tag: 't', parallel: 2, log: () => {} };

    const rec = new LLMClient(config.providers(), new ResponseCache(join(tmp, 'cache'), 'record'), config.prices());
    rec.backoffScale = 0.001;
    const a = await runBench(new RunDir(join(tmp, 'a')), opts, { config, llm: rec, prompts });
    expect(a).toHaveLength(8);
    expect(a.every((r) => r.completed)).toBe(true);
    const live = fake.requests.length;
    expect(live).toBeGreaterThan(20);
    // Probes ran and the isolated engine logged perception for the judges.
    expect(a.every((r) => r.probes.length === 2)).toBe(true);
    expect(a.find((r) => r.mode === 'proto-isolated')!.storyLog).toContain('perceived fully by');
    // Runs differ in their sampling seed (run index is part of the variant).
    const seeds = new Set(fake.requests.map((r) => r.body.seed));
    expect(seeds.size).toBeGreaterThan(1);

    await fake.stop();
    fake = undefined;
    const rep = new LLMClient(config.providers(), new ResponseCache(join(tmp, 'cache'), 'replay'), config.prices());
    const b = await runBench(new RunDir(join(tmp, 'b')), opts, { config, llm: rep, prompts });
    expect(rep.totals.replayed).toBe(rep.totals.calls);
    const key = (r: RunRecord) => r.key;
    expect(b.map(strip).sort((x: any, y: any) => key(x).localeCompare(key(y)))).toEqual(a.map(strip).sort((x: any, y: any) => key(x).localeCompare(key(y))));
    expect(b.every((r) => r.completed)).toBe(true);
  });

  it('resume skips finished runs; meta records prompts and scenario hashes', async () => {
    fake = new FakeLLM(engineReply);
    const url = await fake.start();
    const tmp = mkdtempSync(join(tmpdir(), 'ro-bench-'));
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const llm = new LLMClient(config.providers(), undefined, config.prices());
    const dir = new RunDir(join(tmp, 'r'));
    const opts = { scenarios: [s4], modes: ['baseline'], models: ['ds-flash'], runs: 1, tag: 't', log: () => {} };
    await runBench(dir, opts, { config, llm, prompts });
    const n = fake.requests.length;
    const again = await runBench(dir, { ...opts, resume: true }, { config, llm, prompts });
    expect(again).toHaveLength(0);
    expect(fake.requests.length).toBe(n);
    const meta = dir.readMeta();
    expect(meta.prompts['baseline.main']).toMatch(/^1:/);
    expect(meta.scenarios['s4-item-transfer']).toHaveLength(16);
  });
});

describe('judges and metrics', () => {
  let fake: FakeLLM | undefined;
  afterEach(async () => {
    await fake?.stop();
    fake = undefined;
  });

  it('LLM judge, blind packets, merge and metrics', async () => {
    fake = new FakeLLM((req, n) => (/judge|transcripts|Answer|verdict/i.test(req.body.messages.at(-1).content) && !req.body.stream && n > 1000 ? judgeReply(req) : engineReply(req, n)));
    const url = await fake.start();
    const tmp = mkdtempSync(join(tmpdir(), 'ro-bench-'));
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const llm = new LLMClient(config.providers(), undefined, config.prices());
    llm.backoffScale = 0.001;
    const dir = new RunDir(join(tmp, 'j'));
    await runBench(dir, { scenarios: [s4], modes: ['baseline', 'proto-isolated'], models: ['ds-flash'], runs: 1, tag: 't', log: () => {} }, { config, llm, prompts });

    fake.handler = (req) => judgeReply(req);
    const j = await judgeWithLLM(dir, byId, { config, llm, prompts }, { pairs: 'modes', log: () => {} });
    expect(j.failed).toBe(0);
    const verdicts = dir.readJudgments('llm');
    const kinds = new Set(Object.keys(verdicts).map((k) => k.split('|')[0]));
    expect(kinds).toEqual(new Set(['leak', 'transfer', 'facts', 'pairwise', 'quality']));

    // Blind packets carry no mode or model names; verdicts merge back through the key.
    const n = writePackets(dir, byId, prompts, { pairs: 'modes', seed: 42 });
    expect(n).toBe(Object.keys(verdicts).length);
    const pdir = join(dir.dir, 'judge-packets');
    const files = readdirSync(pdir).filter((f) => f.endsWith('.json'));
    const all = files.flatMap((f) => JSON.parse(readFileSync(join(pdir, f), 'utf8')) as { id: string; kind: string; prompt: string }[]);
    for (const it of all) expect(it.prompt).not.toMatch(/proto-isolated|baseline|ds-flash|deepseek/);
    const answers: Record<string, unknown> = {};
    for (const it of all) answers[it.id] = JSON.parse((judgeReply({ body: { messages: [{ content: it.prompt }] }, headers: {} }) as { content: string }).content);
    writeFileSync(join(pdir, 'verdicts-test.json'), JSON.stringify(answers));
    const m = mergeExternal(dir);
    expect(m).toEqual({ merged: all.length, invalid: [], unknown: 0 });

    const metrics = computeMetrics(dir.records(), byId, dir.readJudgments('llm'), dir.readJudgments('external'), config.prices());
    const iso = metrics.groups.find((g) => g.group.startsWith('proto-isolated'))!;
    expect(iso.leak.n + iso.transfer.n).toBe(2);
    expect(iso.leak.k).toBe(0);
    // External verdicts are preferred over the LLM judge.
    expect(iso.leak.external).toBe(iso.leak.n);
    expect(iso.facts.k).toBe(1);
    expect(iso.quality.n).toBe(1);
    expect(iso.quality.means.overall).toBe(6);
    expect(iso.quality.godmodPerRun).toBe(1);
    expect(metrics.pairwise).toHaveLength(1);
    expect(metrics.pairwise[0]!.n).toBe(1);
  });
});

describe('free-play sessions', () => {
  let fake: FakeLLM | undefined;
  afterEach(async () => {
    await fake?.stop();
    fake = undefined;
  });

  it('expands beats to turns and lets the simulated player write free turns', async () => {
    const f1 = scenarios.find((s) => s.id === 'f1-wakefield')!;
    expect(f1.steps.map((s) => s.id)).toEqual(Array.from({ length: f1.session!.turns }, (_, i) => `t${i + 1}`));
    expect(f1.steps[0]!.script?.length).toBeGreaterThan(0);
    expect(f1.steps.every((s) => s.free)).toBe(true);
    expect(f1.steps.at(-1)!.probes?.length).toBe(4);

    fake = new FakeLLM((req, n) => {
      const last = req.body.messages.at(-1).content as string;
      if (/Write .*next turn/.test(last)) return { kind: 'json', content: `Detective Hale: "Question ${n}?" 'Odd,' he thought.` };
      return engineReply(req, n);
    });
    const url = await fake.start();
    const tmp = mkdtempSync(join(tmpdir(), 'ro-bench-'));
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } }, roles: { player: { model: 'mistral-l3' } } } });
    const llm = new LLMClient(config.providers(), undefined, config.prices());
    const short = { ...f1, session: { ...f1.session!, turns: 3 }, steps: f1.steps.slice(0, 3).map((s, i) => (i === 2 ? { ...s, probes: f1.steps.at(-1)!.probes } : s)) };
    const [rec] = await runBench(new RunDir(join(tmp, 's')), { scenarios: [short], modes: ['baseline'], models: ['ds-flash'], runs: 1, tag: 't', log: () => {} }, { config, llm, prompts });
    expect(rec!.completed).toBe(true);
    expect(rec!.playerCalls).toBe(3);
    const turns = rec!.transcript.filter((e) => e.kind === 'player').map((e) => e.text);
    expect(turns).toHaveLength(3);
    // The label the model added is stripped; the player model is the configured one, not the engine model.
    expect(turns[0]).toMatch(/^"Question \d+\?"/);
    const playerReqs = fake.requests.filter((r) => /Write .*next turn/.test(r.body.messages.at(-1).content));
    expect(playerReqs.every((r) => r.body.model === 'free/mistral-large-3-675b')).toBe(true);
    // The player sees only the visible transcript: the director note about the hidden key is not in its prompt.
    expect(playerReqs.some((r) => /drops it into the top drawer/.test(r.body.messages.at(-1).content))).toBe(false);
    expect(rec!.probes).toHaveLength(4);
  });
});

describe('model references with role overrides', () => {
  it('parses base and role models; keeps provider ids whole', async () => {
    const { parseModelRef, modelRefAlias, engineConfig } = await import('../src/bench/runner.ts');
    expect(parseModelRef('qwen35/writer=glm47/mind=ds-flash')).toEqual({ base: 'qwen35', roles: { writer: 'glm47', mind: 'ds-flash' } });
    expect(parseModelRef('free/deepseek-v4-flash')).toEqual({ base: 'free/deepseek-v4-flash', roles: {} });
    const config = Config.load({ noFiles: true, env: {} });
    expect(modelRefAlias(config, 'qwen35/writer=glm47')).toBe('qwen35~writer-glm47');
    const c = engineConfig(config, 'qwen35/writer=glm47');
    expect(c.role('writer').spec.model).toBe('free/glm-4.7');
    expect(c.role('mind').spec.model).toBe('free/qwen3.5-122b-a10b');
    expect(c.role('judge').spec.model).toBe('free/glm-4.7');
  });
});

describe('pairwise in both orders', () => {
  it('keeps a winner both orders agree on, else a tie; averages scores', async () => {
    const { combineOrders } = await import('../src/bench/judges.ts');
    const s = (o: number) => ({ consistency: 4, knowledge: 4, pov: 4, characters: 4, prose: 4, overall: o });
    const x = { winner: 'r1', scores: { r1: s(5), r2: s(3) } };
    expect(combineOrders(x, { winner: 'r1', scores: { r1: s(4), r2: s(3) } })).toMatchObject({ winner: 'r1', orders: ['r1', 'r1'], scores: { r1: { overall: 4.5 }, r2: { overall: 3 } } });
    expect(combineOrders(x, { winner: 'r2', scores: { r1: s(3), r2: s(5) } }).winner).toBe('tie');
  });
});
