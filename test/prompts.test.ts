import { describe, expect, it } from 'vitest';
import { PromptLibrary, TemplateError, referencedInputs } from '../src/prompts/library.ts';

const tpl = (id: string, inputs: string[], body: string) => `---\nid: ${id}\nversion: 1\ninputs: [${inputs.join(', ')}]\n---\n${body}\n`;

describe('prompt library', () => {
  it('loads the repository templates', () => {
    const lib = PromptLibrary.load('prompts');
    expect(lib.ids()).toEqual(
      expect.arrayContaining(['baseline.main', 'baseline.gm-card', 'baseline.director-note', 'baseline.probe', 'judge.leak', 'judge.transfer', 'judge.pov', 'judge.facts', 'judge.pairwise']),
    );
    const r = lib.render('baseline.probe', { player: 'Hale', char: 'Lydia', question: 'Where is the key?' });
    expect(r.text).toBe('*Hale takes Lydia aside for a private word.* "Where is the key?"');
    expect(r.ref).toBe('baseline.probe@1');
    expect(Object.keys(lib.versions())).toContain('judge.facts');
  });

  it('refuses undeclared inputs at load time', () => {
    const lib = new PromptLibrary();
    expect(() => lib.add(tpl('t.a', ['name'], 'Hi {{nmae}}'))).toThrow(/undeclared input\(s\) nmae/);
  });

  it('item fields inside each are not top-level inputs, @root is', () => {
    expect([...referencedInputs('{{#each items}}{{name}} {{@root.player}}{{/each}} {{title}}')].sort()).toEqual(['items', 'player', 'title']);
    expect([...referencedInputs('{{#if (eq kind "x")}}{{a}}{{else}}{{b}}{{/if}}{{join list ", "}}')].sort()).toEqual(['a', 'b', 'kind', 'list']);
  });

  it('refuses unknown helpers, partials and bad syntax', () => {
    const lib = new PromptLibrary();
    expect(() => lib.add(tpl('t.b', ['x'], '{{lookup x "y"}}'))).toThrow(TemplateError);
    expect(() => lib.add(tpl('t.c', ['x'], '{{> evil}}'))).toThrow(/partials/);
    expect(() => lib.add(tpl('t.d', ['x'], '{{#if x}}open'))).toThrow(TemplateError);
    expect(() => lib.add('no front matter')).toThrow(/front matter/);
  });

  it('requires every declared input at render time, allows undefined values', () => {
    const lib = new PromptLibrary();
    lib.add(tpl('t.e', ['a', 'b'], '{{a}}-{{#if b}}{{b}}{{/if}}'));
    expect(() => lib.render('t.e', { a: 1 })).toThrow(/missing input/);
    expect(lib.render('t.e', { a: 1, b: undefined }).text).toBe('1-');
  });

  it('denies prototype access and does not HTML-escape', () => {
    const lib = new PromptLibrary();
    lib.add(tpl('t.f', ['a'], '[{{a.constructor}}][{{a.__proto__}}]{{a.s}}'));
    expect(lib.render('t.f', { a: { s: '<b>"x" & y</b>' } }).text).toBe('[][]<b>"x" & y</b>');
  });

  it('world overrides keep the declared inputs and mark the ref', () => {
    const lib = new PromptLibrary();
    lib.add(tpl('t.g', ['name'], 'Hello {{name}}'));
    lib.override('t.g', 'Привет, {{name}}!');
    expect(lib.render('t.g', { name: 'Лидия' })).toEqual({ text: 'Привет, Лидия!', ref: 't.g@1+override' });
    expect(() => lib.override('t.g', '{{secret}}')).toThrow(/undeclared/);
    expect(() => lib.override('t.none', 'x')).toThrow(/unknown template/);
  });

  it('removes standalone block lines (readable multi-line templates)', () => {
    const lib = new PromptLibrary();
    lib.add(tpl('t.h', ['list'], 'A\n{{#each list}}\n- {{this}}\n{{/each}}\nB'));
    expect(lib.render('t.h', { list: ['x', 'y'] }).text).toBe('A\n- x\n- y\nB');
  });
});
