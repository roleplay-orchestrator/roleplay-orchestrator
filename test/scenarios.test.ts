import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { toProtoScenario } from '../proto/adapter.ts';
import { SCENARIOS } from '../proto/scenarios/index.ts';
import { ScenarioError, checkScenario, loadScenarios, parseScenario, selectScenarios } from '../src/bench/scenario.ts';

const norm = (x: unknown) => JSON.parse(JSON.stringify(x));

describe('bench scenarios (YAML)', () => {
  const all = loadScenarios('scenarios');

  it('all scenario files load and pass semantic checks', () => {
    expect(all.length).toBeGreaterThanOrEqual(5);
    for (const s of all) expect(checkScenario(s)).toEqual([]);
  });

  it('S1–S5 in YAML are exactly the prototype TypeScript scenarios', () => {
    for (const proto of Object.values(SCENARIOS)) {
      const bench = all.find((s) => s.id === proto.id);
      expect(bench, proto.id).toBeDefined();
      expect(norm(toProtoScenario(bench!))).toEqual(norm(proto));
    }
  });

  it('selects by id, id prefix and @suite', () => {
    expect(selectScenarios(all, 's1').map((s) => s.id)).toEqual(['s1-archive-key']);
    expect(selectScenarios(all, 's1,s4').map((s) => s.id)).toEqual(['s1-archive-key', 's4-item-transfer']);
    expect(selectScenarios(all, '@quick').map((s) => s.id)).toEqual(expect.arrayContaining(['s1-archive-key', 's4-item-transfer']));
    expect(() => selectScenarios(all, 'nope')).toThrow(ScenarioError);
  });

  describe('semantic checks catch broken scenarios', () => {
    const base = () => YAML.parse(readFileSync('scenarios/s1-archive-key.yaml', 'utf8'));
    const expectErr = (mutate: (s: any) => void, re: RegExp) => {
      const s = base();
      mutate(s);
      expect(() => parseScenario(s, 'test')).toThrow(re);
    };
    it('unknown references', () => {
      expectErr((s) => (s.world.characters[1].location = 'attic'), /unknown location "attic"/);
      expectErr((s) => (s.world.items[0].at = { char: 'ghost' }), /unknown char "ghost"/);
      expectErr((s) => (s.steps[0].script[0].patches[0].to = 'moon'), /move to unknown "moon"/);
      expectErr((s) => (s.steps[4].probes[0].char = 'ghost'), /unknown character "ghost"/);
      expectErr((s) => (s.pov[0].after = 'never'), /unknown step "never"/);
    });
    it('structure rules', () => {
      expectErr((s) => (s.world.characters[1].player = true), /exactly one character/);
      expectErr((s) => delete s.steps[4].probes[0].forbidden, /leak probes need "forbidden"/);
      expectErr((s) => (s.steps[4].probes[0].char = 'detective'), /not the player/);
      expectErr((s) => (s.world.locations[1].exits[0].door = 'open'), /described differently/);
      expectErr((s) => (s.steps[0].script[0].noticedBy = ['lydia']), /only for hidden/);
      expectErr((s) => (s.steps.push({ id: 'empty' })), /needs "player" or "script"/);
      expectErr((s) => (s.world.items[1].id = 'hall'), /share one id space/);
      expectErr((s) => (s.world.unknownField = 1), /Unrecognized key/);
    });
  });
});
