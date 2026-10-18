import { afterEach, describe, expect, it } from 'vitest';
import { PassThrough } from 'node:stream';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { Config } from '../src/config/config.ts';
import { LLMClient } from '../src/llm/client.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { CompatServer } from '../src/server/compat.ts';
import { CompatTui, fit } from '../src/server/tui.ts';
import { Tracer } from '../src/trace/trace.ts';
import { FakeLLM } from './helpers/fake-llm.ts';

const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

describe('compat server screen', () => {
  let fake: FakeLLM | undefined;
  let server: Server | undefined;
  afterEach(async () => {
    server?.close();
    await fake?.stop();
  });

  it('cuts lines by display width, CJK counted double, colours kept', () => {
    expect(plain(fit('조선영전록 story', 6))).toBe('조선영');
    expect(fit('\x1b[1mbold\x1b[0m text', 4)).toMatch(/^\x1b\[1mbold\x1b\[0m/);
    expect(plain(fit('\x1b[1mbold\x1b[0m text', 4))).toBe('bold');
  });

  it('shows requests, canon and cards, and changes canon and cards from the keyboard', async () => {
    fake = new FakeLLM((req) => {
      const last = (req.body.messages as { content: string }[]).at(-1)!.content;
      if (/You prepare one turn of an interactive roleplay/.test(last)) return { kind: 'json', content: JSON.stringify({ size: 'short', spoke: true, private: [], unseen: [], things: [{ term: 'train', said: true }] }) };
      if (/You keep the canon/.test(last)) return { kind: 'json', content: JSON.stringify({ things: [{ term: 'train', status: 'absent', fact: 'Nobody here has seen a train.', confidence: 'high' }] }) };
      return { kind: 'json', content: 'She tilted her head.' };
    });
    const url = await fake.start();
    const dir = mkdtempSync(join(tmpdir(), 'ro-tui-'));
    writeFileSync(join(dir, 'bram.json'), JSON.stringify({ data: { name: 'Bram', description: 'Bram keeps a lighthouse on a cold northern coast and talks to the gulls about the weather.', first_mes: 'The lamp turned slowly above the black water while Bram counted the ships that never came.' } }));
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const tracer = new Tracer();
    const compat = new CompatServer({ config, llm: new LLMClient(config.providers()), prompts: PromptLibrary.load('prompts'), defaultModel: 'claw:test-model', canon: 'auto', tracer, cardsDir: dir });
    compat.cards.load();
    server = await compat.listen(0);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;

    const input = new PassThrough() as unknown as NodeJS.ReadStream;
    let screen = '';
    const output = { columns: 120, rows: 30, write: (s: string) => ((screen = s), true), on: () => output } as unknown as NodeJS.WriteStream;
    let quit = false;
    const tui = new CompatTui({ server: compat, tracer, url: base, input, output, onQuit: () => (quit = true) });
    tui.start();
    const key = (k: string) => (input as unknown as PassThrough).emit('data', k);
    expect(plain(screen)).toContain('No requests yet');

    const messages = [{ role: 'system', content: 'You are a novelist.' }, { role: 'assistant', content: 'The lamp turned slowly above the black water while Bram counted the ships that never came.' }, { role: 'user', content: '"I came on the last train," I said.' }];
    await fetch(`${base}/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages, temperature: 0.7 }) });
    key('1');
    expect(plain(screen)).toContain('✓');
    expect(plain(screen)).toContain('canon: train → absent (high) — Nobody here has seen a train.');
    expect(plain(screen)).toContain('temperature=0.7');
    expect(plain(screen)).toContain('card: Bram');

    key('2');
    expect(plain(screen)).toContain('train → absent — Nobody here has seen a train.');
    key('\x1b[C');
    key('a');
    for (const ch of 'the lamp never goes out') key(ch);
    key('\r');
    const chat = compat.chats.list()[0]!;
    expect(chat.points.map((p) => p.text)).toEqual(['the lamp never goes out']);
    expect(plain(screen)).toContain('yours: the lamp never goes out');
    // The first item is the decision: x drops it.
    key('x');
    expect(chat.canon).toEqual([]);
    expect(chat.dropped).toEqual(['train']);

    key('3');
    expect(plain(screen)).toContain('Bram · 0 lore · 0 images · 1 chats');
    key('n');
    expect(chat.cardOff).toBe(true);
    key('m');
    expect(compat.cardMatch).toBe(false);
    key('q');
    expect(quit).toBe(true);
    tui.stop();
  });
});
