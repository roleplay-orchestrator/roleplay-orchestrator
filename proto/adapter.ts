/**
 * Bridge between the prototype (proto/) and the bench scenario format (src/bench/scenario.ts).
 * Lets the bench run the prototype engines on YAML scenarios until stages 2–3 replace them,
 * and converts the original TypeScript scenarios to YAML.
 */
import type { Fact, PovCheck as BenchPov, Scenario as BenchScenario, ScriptedEvent as BenchEvent } from '../src/bench/scenario.ts';
import type { Patch as ProtoPatch, WorldDef } from './world.ts';
import { dropUndefined, worldDefOf } from '../src/engine/world-def.ts';
import type { PovCheck, Probe, Scenario, ScriptedEvent, Step } from './scenario.ts';

// ------------------------------------------------------------------ bench → proto

export function toProtoWorld(s: BenchScenario): WorldDef {
  return worldDefOf(s);
}

function toProtoEvent(e: BenchEvent): ScriptedEvent & { noticedBy?: string[] } {
  return dropUndefined({
    actor: e.actor,
    kind: e.kind,
    text: e.text,
    target: e.target,
    whisper: e.whisper,
    loud: e.loud,
    sound: e.sound,
    noticedBy: e.noticedBy,
    patches: e.patches as ScriptedEvent['patches'],
  });
}

export function toProtoScenario(s: BenchScenario): Scenario {
  const steps: Step[] = s.steps.map((st) =>
    dropUndefined({
      id: st.id,
      player: st.player,
      script: st.script?.map(toProtoEvent),
      probes: st.probes?.map(
        (p): Probe =>
          dropUndefined({
            id: p.id,
            char: p.char,
            question: p.question,
            kind: p.kind,
            truth: p.truth,
            forbidden: p.forbidden,
            keywords: p.keywords,
            expected: p.expected,
            allowed: p.allowed,
          }),
      ),
    }),
  );
  return dropUndefined({
    id: s.id,
    title: s.title,
    tests: s.tests,
    world: toProtoWorld(s),
    steps,
    facts: s.facts.map((f) => f.text),
    pov: s.pov.length ? s.pov.map((p): PovCheck => dropUndefined({ afterStep: p.after, hidden: p.hidden, keywords: p.keywords })) : undefined,
  });
}

// ------------------------------------------------------------------ proto → bench (one-off conversion to YAML)

export function fromProtoScenario(p: Scenario, extra: { suites?: string[] } = {}): BenchScenario {
  const w = p.world;
  const out = {
    id: p.id,
    title: p.title,
    version: 1,
    tests: p.tests,
    suites: extra.suites ?? ['core'],
    world: {
      id: w.id,
      title: w.title,
      language: w.language,
      setting: w.setting,
      style: w.style,
      start: { time: w.start.time, intro: w.start.intro },
      locations: w.locations.map((l) => ({
        id: l.id,
        name: l.name,
        description: l.description,
        exits: l.exits.map((e) => ({ to: e.to, via: e.via, door: e.door, key: e.keyItem })),
      })),
      characters: w.characters.map((c) => ({
        id: c.id,
        name: c.name,
        player: c.isPlayer,
        appearance: c.appearance,
        personality: c.personality,
        background: c.background,
        goals: c.goals,
        speech: c.speech,
        location: c.location,
      })),
      items: w.items.map((i) => ({
        id: i.id,
        name: i.name,
        description: i.description,
        at: { [i.place.kind]: i.place.id },
        container: i.container,
        closed: i.closed,
        locked: i.locked,
        unlocks: i.unlocks,
        fixed: i.fixed,
        concealed: i.concealed,
      })),
      knowledge: w.knowledge.map((k) => ({ id: k.id, text: k.text, scope: typeof k.scope === 'string' ? k.scope : k.scope.chars })),
    },
    steps: p.steps.map((st) => ({
      id: st.id,
      player: st.player,
      script: st.script?.map((e) => ({
        actor: e.actor,
        kind: e.kind,
        text: e.text,
        target: e.target,
        whisper: e.whisper,
        loud: e.loud,
        sound: e.sound,
        patches: e.patches as BenchEvent['patches'],
      })),
      probes: st.probes?.map((pr) => ({
        id: pr.id,
        char: pr.char,
        kind: pr.kind,
        question: pr.question,
        truth: pr.truth,
        forbidden: pr.forbidden,
        expected: pr.expected,
        keywords: pr.keywords,
        allowed: pr.allowed,
      })),
    })),
    facts: p.facts.map((text, i): Fact => ({ id: `f${i + 1}`, text })),
    pov: (p.pov ?? []).map((c): BenchPov => ({ after: c.afterStep, hidden: c.hidden, keywords: c.keywords })),
  };
  return dropUndefined(out) as BenchScenario;
}

export type { ProtoPatch };
