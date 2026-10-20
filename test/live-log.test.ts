import { describe, expect, it } from 'vitest';
import { Tracer } from '../src/trace/trace.ts';
import { PrettyLog, parseShow } from '../src/trace/pretty.ts';
import { BudgetWatch, budgetLine, openRouterBudget } from '../src/llm/budget.ts';

describe('live log (docs/logging.md)', () => {
  it('parses presets and categories, with removals, and refuses unknown names', () => {
    expect([...parseShow('brief')]).toEqual(['turn', 'desk', 'canon', 'size', 'gm', 'format', 'story']);
    expect([...parseShow('debug,-plan,prompt')].includes('plan')).toBe(false);
    expect(parseShow('debug,-plan,prompt').has('prompt')).toBe(true);
    expect(parseShow('off').size).toBe(0);
    expect(() => parseShow('turns')).toThrow(/unknown category "turns"/);
  });

  it('renders notes and model calls by category, live and from a trace file alike', async () => {
    const lines: string[] = [];
    const t = new Tracer();
    t.on(new PrettyLog((x) => lines.push(x), { show: parseShow('brief') }).listen);
    t.note('turn', { turn: 't3', mode: 'gm-v2-hc', input: '"Is there a train?" He wondered if she lied.' });
    const desk = t.start('llm', 'desk', { role: 'desk', model: 'luna', messages: [{ role: 'user', content: 'x' }] });
    t.end(desk, { usage: { promptTokens: 812, completionTokens: 96 }, costUsd: 0.0003, content: '{}' });
    t.note('desk', { size: 'short', why: 'one question', spoke: true, cut: ['He wondered if she lied.'], things: [{ term: 'train', said: true }] });
    t.note('canon.decision', { term: 'train', status: 'absent', confidence: 'high', fact: "Nobody here has heard of a 'train'.", reading: 'the tail of a gown', keepOut: ['rails'] });
    const judge = t.start('llm', 'judge', { role: 'judge:leak', model: 'gemini' });
    t.end(judge, { usage: { promptTokens: 10, completionTokens: 2 }, costUsd: 0 });
    const gm = t.start('llm', 'baseline', { role: 'baseline', model: 'glm', messages: [{ role: 'user', content: 'y'.repeat(360) }], stream: true });
    t.event(gm, 'attempt_failed', { attempt: 1, kind: 'rate_limit', status: 429, message: 'slow down' });
    t.end(gm, { usage: { promptTokens: 9400, completionTokens: 600 }, costUsd: 0.0021, content: '<plan>She does not know.</plan>She tilts her head.', ttftMs: 2100 });
    t.note('turn.end', { turn: 't3', calls: 3, promptTokens: 10222, completionTokens: 698, costUsd: 0.0024, latencyMs: 12900 });
    const text = lines.join('');
    expect(text).toContain('── t3 · gm-v2-hc ──');
    expect(text).toContain('cut (private): He wondered if she lied.');
    expect(text).toContain('named aloud or shown: train');
    expect(text).toContain("train → absent (high) · Nobody here has heard of a 'train'. · heard as: the tail of a gown");
    expect(text).toMatch(/gm {5}← glm \d\.\ds \(first words 2\.1s\) · 9400→600 tok \(plan ~\d+, text ~\d+\) · \$0\.0021/);
    expect(text).toContain('── t3 done · 3 calls · 10.2k→698 tok · $0.0024 · 12.9s ──');
    // brief leaves out other calls, retries and keep-out words.
    expect(text).not.toMatch(/judge|attempt 1 failed|rails/);
    // The same spans read back from a file, with debug: retries and other calls appear.
    const out: string[] = [];
    const view = new PrettyLog((x) => out.push(x), { show: parseShow('debug') });
    for (const s of t.spans) if (s.endedAt) view.replay(s);
    expect(out.join('')).toContain('judge:leak ← gemini');
    expect(out.join('')).toContain('attempt 1 failed (rate_limit 429): slow down — retrying');
  });

  it('shows what is left on OpenRouter at the end of a turn: the last reading minus what was spent since', async () => {
    const fake = (async (url: string) =>
      new Response(JSON.stringify({ data: url.endsWith('/key') ? { limit: 28, limit_remaining: 3.65 } : { total_credits: 79.66, total_usage: 63.47 } }), { status: 200 })) as unknown as typeof fetch;
    const r = await openRouterBudget('https://openrouter.ai/api/v1', 'sk', {}, fake);
    expect(r).toMatchObject({ remaining: 3.65, scope: 'key', keyLimit: 28 });
    expect(budgetLine(r)).toBe('$3.65 left (key limit $28; account $16)');
    const down = (async () => new Response('no', { status: 401 })) as unknown as typeof fetch;
    expect(await openRouterBudget('https://openrouter.ai/api/v1', undefined, {}, down)).toBeUndefined();

    let reads = 0;
    const watch = new BudgetWatch(async () => ({ remaining: reads++ === 0 ? 3.65 : 3.6, scope: 'key' as const }));
    await watch.refresh();
    const lines: string[] = [];
    const t = new Tracer();
    t.on(watch.listen);
    t.on(new PrettyLog((x) => lines.push(x), { show: parseShow('brief'), budget: () => watch.left() }).listen);
    const gm = t.start('llm', 'compat', { role: 'compat', model: 'glm' });
    t.end(gm, { usage: { promptTokens: 100, completionTokens: 10 }, costUsd: 0.05 });
    t.note('turn.end', { turn: '#1', calls: 1, promptTokens: 100, completionTokens: 10, costUsd: 0.05, latencyMs: 900 });
    expect(lines.join('')).toContain('$0.050 · left $3.60 on the key · 0.9s');
    // The turn's end asked for a fresh reading; it replaces the estimate.
    await watch.refresh();
    expect(watch.left()).toEqual({ usd: 3.6, scope: 'key' });
  });
});

