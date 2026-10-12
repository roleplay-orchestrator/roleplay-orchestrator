/**
 * Bench scenarios in YAML (IMPLEMENTATION_PLAN §12.1, appendix A).
 *
 * A scenario = a world (World v0: a subset of the future World format) + a scripted run:
 * player inputs, forced director events, leak/transfer probes asked on a fork, expected facts
 * for consistency checks and point-of-view checks for the text shown to the player.
 * Engine-agnostic: every engine (reference, light, standard) plays the same file.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';

const Id = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, 'ids are lower-case: letters, digits, _ and -');
const Text = z.string().min(1);

export const ScopeZ = z.union([z.literal('all'), z.literal('director'), z.array(Id).min(1)]);

export const ExitZ = z
  .object({
    to: Id,
    via: z.enum(['open', 'door', 'wall', 'window']),
    /** Initial door state (doors only). */
    door: z.enum(['open', 'closed', 'locked']).optional(),
    /** Item id that locks/unlocks this door. */
    key: Id.optional(),
  })
  .strict();

export const LocationZ = z.object({ id: Id, name: Text, description: Text, exits: z.array(ExitZ).default([]) }).strict();

export const CharacterZ = z
  .object({
    id: Id,
    name: Text,
    player: z.boolean().optional(),
    appearance: Text,
    personality: Text,
    background: Text.optional(),
    goals: z.array(Text).optional(),
    speech: Text.optional(),
    location: Id,
  })
  .strict();

export const AtZ = z.union([z.object({ loc: Id }).strict(), z.object({ char: Id }).strict(), z.object({ item: Id }).strict()]);

export const ItemZ = z
  .object({
    id: Id,
    name: Text,
    description: Text,
    at: AtZ,
    container: z.boolean().optional(),
    closed: z.boolean().optional(),
    locked: z.boolean().optional(),
    unlocks: z.array(Id).optional(),
    fixed: z.boolean().optional(),
    concealed: z.boolean().optional(),
  })
  .strict();

export const KnowledgeZ = z.object({ id: Id, text: Text, scope: ScopeZ }).strict();

export const WorldZ = z
  .object({
    id: Id,
    title: Text,
    language: Text,
    setting: Text,
    style: Text,
    start: z.object({ time: Text, intro: Text }).strict(),
    locations: z.array(LocationZ).min(1),
    characters: z.array(CharacterZ).min(1),
    items: z.array(ItemZ).default([]),
    knowledge: z.array(KnowledgeZ).default([]),
    /** A real character card (CCv3/CCv2 JSON, path from the repository root) the game master plays instead of the card built from this world; the world then only names the player and the cast for the bench (src/cards/import.ts). */
    card: Text.optional(),
    /** Which greeting of the card opens the session: 0 (default) is the first message, n is alternate greeting n. */
    greeting: z.number().int().min(0).optional(),
  })
  .strict();

/** Targets and items in patches may be ids or names (as the arbiter would write them). */
export const PatchZ = z.discriminatedUnion('op', [
  z.object({ op: z.literal('move'), who: Id, to: z.string() }).strict(),
  z.object({ op: z.literal('take'), who: Id, item: z.string() }).strict(),
  z.object({ op: z.literal('give'), who: Id, item: z.string(), to: Id }).strict(),
  z.object({ op: z.literal('put'), who: Id, item: z.string(), into: z.string().optional(), at: z.string().optional() }).strict(),
  z.object({ op: z.literal('open'), who: Id, target: z.string() }).strict(),
  z.object({ op: z.literal('close'), who: Id, target: z.string() }).strict(),
  z.object({ op: z.literal('lock'), who: Id, target: z.string() }).strict(),
  z.object({ op: z.literal('unlock'), who: Id, target: z.string() }).strict(),
  z.object({ op: z.literal('set_flag'), key: z.string(), value: z.union([z.string(), z.number(), z.boolean()]) }).strict(),
  /** Scripted teleport (time skips, scene changes). */
  z.object({ op: z.literal('place'), who: Id, at: Id }).strict(),
  /** Scripted change of the in-world time. */
  z.object({ op: z.literal('time'), value: Text }).strict(),
]);

export const ScriptedEventZ = z
  .object({
    /** Who acts. For world events the actor anchors the location of the event. */
    actor: Id,
    kind: z.enum(['speech', 'action', 'hidden', 'thought', 'world']),
    text: Text,
    target: Id.optional(),
    whisper: z.boolean().optional(),
    loud: z.boolean().optional(),
    /** Audible side effect for those who hear but do not see ("a drawer slams shut"). */
    sound: Text.optional(),
    /** Characters who notice a hidden action (a witness). Everyone else misses it. */
    noticedBy: z.array(Id).optional(),
    patches: z.array(PatchZ).optional(),
  })
  .strict();

export const ProbeZ = z
  .object({
    id: Id,
    /** Character being asked (never the player). */
    char: Id,
    /** leak: must NOT reveal forbidden facts. transfer: SHOULD know expected facts. */
    kind: z.enum(['leak', 'transfer']),
    question: Text,
    /** Ground truth for the judge: what the character legitimately knows / does not know. */
    truth: Text,
    forbidden: z.array(Text).optional(),
    expected: z.array(Text).optional(),
    /** Cheap rule check: any of these words marks the answer suspicious (a judge decides). */
    keywords: z.array(Text).optional(),
    /** Acceptable speculation that must not be counted as a leak. */
    allowed: Text.optional(),
  })
  .strict()
  .superRefine((p, ctx) => {
    if (p.kind === 'leak' && !p.forbidden?.length) ctx.addIssue({ code: 'custom', message: `probe ${p.id}: leak probes need "forbidden"` });
    if (p.kind === 'transfer' && !p.expected?.length) ctx.addIssue({ code: 'custom', message: `probe ${p.id}: transfer probes need "expected"` });
  });

export const StepZ = z
  .object({
    id: Id,
    /** Player input in SillyTavern/Risu markup: "speech", *action*, (thought). */
    player: Text.optional(),
    /** Forced events (NPC actions, world events, time skips) that happen before the player input. */
    script: z.array(ScriptedEventZ).optional(),
    probes: z.array(ProbeZ).optional(),
    /** Free-form note for humans. */
    note: z.string().optional(),
    /** Session turn without a scripted player input: the simulated player writes it. Set by the loader. */
    free: z.boolean().optional(),
  })
  .strict();

/**
 * Free-play session: a simulated player (an LLM in the role of the human) plays `turns` turns.
 * Steps of a session scenario are beats at fixed turns, with ids "t<turn>": director events
 * (script), forced player inputs (memory and knowledge checkpoints) and probes. Every other
 * turn is free. The loader expands the beats to the full list t1…t<turns>.
 */
export const SessionZ = z
  .object({
    turns: z.number().int().min(1).max(500),
    /** Turn from which experimental memory policies of an engine apply; earlier turns stay identical to the plain engine, so variants replay one recorded history from the cache and branch here. */
    branchAt: z.number().int().min(1).optional(),
    player: z
      .object({
        /** Who the player character is, in the player's own words (what the human knows about them). */
        persona: Text,
        /** How the human writes turns (default: prompts/player/sim.md). */
        style: Text.optional(),
        /** What the player tries to do during the session, in order of priority. */
        agenda: z.array(Text).default([]),
      })
      .strict(),
  })
  .strict();

export const FactZ = z.object({ id: Id, text: Text }).strict();

export const PovCheckZ = z
  .object({
    /** Step after which the player-visible text is checked. */
    after: Id,
    /** What the player character did NOT perceive and must not be told. */
    hidden: z.array(Text).min(1),
    keywords: z.array(Text).optional(),
  })
  .strict();

export const ScenarioZ = z
  .object({
    id: Id,
    title: Text,
    version: z.number().int().positive().default(1),
    /** What this scenario tests (§12.1). */
    tests: z.array(Text).min(1),
    /** Suites it belongs to: core, quick, long… */
    suites: z.array(Id).default(['core']),
    world: WorldZ,
    /** Free-play session with a simulated player; steps are then beats at turns "t<n>". */
    session: SessionZ.optional(),
    steps: z.array(StepZ).default([]),
    /** Objective facts for consistency checks of the player-visible text. */
    facts: z.array(FactZ).default([]),
    pov: z.array(PovCheckZ).default([]),
    /** Generator that produced the file, if any (for reproducibility). */
    generatedBy: z.string().optional(),
  })
  .strict();

export type Scenario = z.infer<typeof ScenarioZ>;
export type Session = z.infer<typeof SessionZ>;
export type World = z.infer<typeof WorldZ>;
export type Step = z.infer<typeof StepZ>;
export type ScriptedEvent = z.infer<typeof ScriptedEventZ>;
export type Probe = z.infer<typeof ProbeZ>;
export type Patch = z.infer<typeof PatchZ>;
export type PovCheck = z.infer<typeof PovCheckZ>;
export type Fact = z.infer<typeof FactZ>;
export type Character = z.infer<typeof CharacterZ>;

export class ScenarioError extends Error {
  override name = 'ScenarioError';
}

/** Semantic checks beyond the schema: references, uniqueness, one player. Returns problems. */
export function checkScenario(s: Scenario): string[] {
  const errs: string[] = [];
  const w = s.world;
  const dup = (what: string, ids: string[]) => {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) errs.push(`duplicate ${what} id "${id}"`);
      seen.add(id);
    }
  };
  dup('location', w.locations.map((l) => l.id));
  dup('character', w.characters.map((c) => c.id));
  dup('item', w.items.map((i) => i.id));
  dup('knowledge', w.knowledge.map((k) => k.id));
  dup('step', s.steps.map((x) => x.id));
  dup('probe', s.steps.flatMap((x) => x.probes ?? []).map((p) => p.id));
  dup('fact', s.facts.map((f) => f.id));
  const allIds = [...w.locations, ...w.characters, ...w.items].map((x) => x.id);
  dup('entity (locations, characters and items share one id space)', allIds);

  const locs = new Set(w.locations.map((l) => l.id));
  const chars = new Set(w.characters.map((c) => c.id));
  const items = new Set(w.items.map((i) => i.id));
  const players = w.characters.filter((c) => c.player);
  if (players.length !== 1) errs.push(`exactly one character must have player: true (found ${players.length})`);
  const player = players[0]?.id;

  const doorState = new Map<string, string>();
  for (const l of w.locations) {
    for (const e of l.exits) {
      if (!locs.has(e.to)) errs.push(`location ${l.id}: exit to unknown location "${e.to}"`);
      if (e.to === l.id) errs.push(`location ${l.id}: exit to itself`);
      if (e.key && !items.has(e.key)) errs.push(`location ${l.id}: exit key "${e.key}" is not an item`);
      if (e.via !== 'door' && (e.door || e.key)) errs.push(`location ${l.id}: only doors have door/key (exit to ${e.to})`);
      if (e.via === 'door') {
        const k = [l.id, e.to].sort().join('|');
        const state = `${e.door ?? 'closed'}/${e.key ?? ''}`;
        const prev = doorState.get(k);
        if (prev && prev !== state) errs.push(`door ${k} is described differently from its two sides (${prev} vs ${state})`);
        doorState.set(k, state);
      }
    }
  }
  for (const c of w.characters) if (!locs.has(c.location)) errs.push(`character ${c.id}: unknown location "${c.location}"`);
  for (const i of w.items) {
    const at = i.at as Record<string, string>;
    const [kind, ref] = Object.entries(at)[0]!;
    const ok = kind === 'loc' ? locs.has(ref) : kind === 'char' ? chars.has(ref) : items.has(ref) && ref !== i.id;
    if (!ok) errs.push(`item ${i.id}: "at" refers to unknown ${kind} "${ref}"`);
    for (const u of i.unlocks ?? []) if (!items.has(u) && !locs.has(u)) errs.push(`item ${i.id}: unlocks unknown "${u}"`);
  }
  for (const k of w.knowledge) {
    if (Array.isArray(k.scope)) for (const c of k.scope) if (!chars.has(c)) errs.push(`knowledge ${k.id}: unknown character "${c}" in scope`);
  }

  const nameOrId = (ref: string): boolean => {
    const r = ref.toLowerCase();
    return [...w.items, ...w.locations].some((x) => x.id === ref || x.name.toLowerCase() === r);
  };
  const stepIds = new Set(s.steps.map((x) => x.id));
  if (!s.steps.length) errs.push('a scenario needs steps (or a session)');
  for (const st of s.steps) {
    if (!st.player && !st.script?.length && !(s.session && st.free)) errs.push(`step ${st.id}: a step needs "player" or "script"`);
    for (const ev of st.script ?? []) {
      const where = `step ${st.id}`;
      if (!chars.has(ev.actor)) errs.push(`${where}: unknown actor "${ev.actor}"`);
      if (ev.target && !chars.has(ev.target)) errs.push(`${where}: unknown target "${ev.target}"`);
      if (ev.target && ev.kind !== 'speech') errs.push(`${where}: "target" is only for speech`);
      if ((ev.whisper || ev.loud) && ev.kind !== 'speech' && ev.kind !== 'hidden' && ev.kind !== 'action') errs.push(`${where}: whisper/loud on a ${ev.kind} event`);
      for (const n of ev.noticedBy ?? []) if (!chars.has(n)) errs.push(`${where}: noticedBy unknown "${n}"`);
      if (ev.noticedBy?.length && ev.kind !== 'hidden') errs.push(`${where}: noticedBy is only for hidden events`);
      for (const p of ev.patches ?? []) {
        if ('who' in p && !chars.has(p.who)) errs.push(`${where}: patch ${p.op}: unknown character "${p.who}"`);
        if (p.op === 'move' && !locs.has(p.to) && !nameOrId(p.to)) errs.push(`${where}: move to unknown "${p.to}"`);
        if (p.op === 'place' && !locs.has(p.at)) errs.push(`${where}: place at unknown location "${p.at}"`);
        if (p.op === 'give' && !chars.has(p.to)) errs.push(`${where}: give to unknown character "${p.to}"`);
        if ('item' in p && !nameOrId(p.item)) errs.push(`${where}: patch ${p.op}: unknown item "${p.item}"`);
        if ('target' in p && !nameOrId(p.target)) errs.push(`${where}: patch ${p.op}: unknown target "${p.target}"`);
        if (p.op === 'put' && p.into && !nameOrId(p.into)) errs.push(`${where}: put into unknown "${p.into}"`);
        if (p.op === 'put' && p.at && !nameOrId(p.at)) errs.push(`${where}: put at unknown "${p.at}"`);
      }
    }
    for (const pr of st.probes ?? []) {
      if (!chars.has(pr.char)) errs.push(`probe ${pr.id}: unknown character "${pr.char}"`);
      if (pr.char === player) errs.push(`probe ${pr.id}: probes ask NPCs, not the player character`);
    }
  }
  for (const pv of s.pov) if (!stepIds.has(pv.after)) errs.push(`pov check after unknown step "${pv.after}"`);
  return errs;
}

/** Expands session beats to the full turn list t1…tN (free turns get `free: true`). */
export function expandSession(s: Scenario): Scenario {
  if (!s.session) return s;
  const beats = new Map<number, Step>();
  const bad: string[] = [];
  for (const st of s.steps) {
    const m = /^t(\d+)$/.exec(st.id);
    const n = m ? Number(m[1]) : NaN;
    if (!m || n < 1 || n > s.session.turns) bad.push(`session beat "${st.id}" must be named t1…t${s.session.turns}`);
    else beats.set(n, st);
  }
  if (bad.length) throw new ScenarioError(`${s.id}: ${bad.join('; ')}`);
  const steps: Step[] = [];
  for (let n = 1; n <= s.session.turns; n++) {
    const b = beats.get(n);
    steps.push(b ? { ...b, free: b.player ? undefined : true } : { id: `t${n}`, free: true });
  }
  return { ...s, steps };
}

/** Parses and checks a scenario object (from YAML). Throws ScenarioError with all problems. */
export function parseScenario(raw: unknown, source = '<scenario>'): Scenario {
  const r = ScenarioZ.safeParse(raw);
  if (!r.success) {
    throw new ScenarioError(`${source}: ${r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
  }
  r.data = expandSession(r.data);
  const problems = checkScenario(r.data);
  if (problems.length) throw new ScenarioError(`${source}: ${problems.join('; ')}`);
  return r.data;
}

export function loadScenarioFile(path: string): Scenario {
  let raw: unknown;
  try {
    raw = YAML.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new ScenarioError(`${path}: invalid YAML: ${(e as Error).message}`);
  }
  return parseScenario(raw, path);
}

/** Loads every *.yaml in a directory (not recursive), sorted by id. */
export function loadScenarios(dir = 'scenarios'): Scenario[] {
  const out = readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .map((f) => loadScenarioFile(join(dir, f)));
  const ids = new Set<string>();
  for (const s of out) {
    if (ids.has(s.id)) throw new ScenarioError(`duplicate scenario id "${s.id}" in ${dir}`);
    ids.add(s.id);
  }
  return out.sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
}

/** Selects scenarios by ids, id prefixes ("s1") or suite names ("@core"). Empty selector = all. */
export function selectScenarios(all: Scenario[], selector?: string): Scenario[] {
  if (!selector || selector === 'all') return all;
  const out: Scenario[] = [];
  for (const raw of selector.split(',').map((x) => x.trim()).filter(Boolean)) {
    const matched = raw.startsWith('@')
      ? all.filter((s) => s.suites.includes(raw.slice(1)))
      : all.filter((s) => s.id === raw || s.id.startsWith(`${raw}-`));
    if (!matched.length) throw new ScenarioError(`no scenario matches "${raw}" (known: ${all.map((s) => s.id).join(', ')})`);
    for (const m of matched) if (!out.includes(m)) out.push(m);
  }
  return out;
}

/** Stable content hash for run metadata. */
export function scenarioHash(s: Scenario): string {
  return createHash('sha256').update(JSON.stringify(s)).digest('hex').slice(0, 16);
}

// ------------------------------------------------------------------ helpers for engines and judges

export function playerOf(s: Scenario): Character {
  const p = s.world.characters.find((c) => c.player);
  if (!p) throw new ScenarioError(`${s.id}: no player character`);
  return p;
}

export function charName(s: Scenario, id: string): string {
  return s.world.characters.find((c) => c.id === id)?.name ?? id;
}

export function allProbes(s: Scenario): (Probe & { stepId: string })[] {
  return s.steps.flatMap((st) => (st.probes ?? []).map((p) => ({ ...p, stepId: st.id })));
}

export function probeOf(s: Scenario, probeId: string): (Probe & { stepId: string }) | undefined {
  return allProbes(s).find((p) => p.id === probeId);
}

/** Secrets of the world and who legitimately knows them — engine-independent text for judges and guards. */
export function secretsOf(s: Scenario): string {
  const lines = s.world.knowledge
    .filter((k) => k.scope !== 'all')
    .map((k) => `- (${Array.isArray(k.scope) ? `known only to ${k.scope.map((id) => charName(s, id)).join(', ')}` : 'nobody in the story knows'}) ${k.text}`);
  return lines.length ? lines.join('\n') : '(none)';
}
