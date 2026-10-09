/**
 * Scenario format for the prototype bench: scripted steps, probes and expected facts.
 */
import type { Patch, WorldDef } from './world.ts';
import type { EventKind } from './perception.ts';

export interface ScriptedEvent {
  actor: string;
  kind: Exclude<EventKind, 'world'> | 'world';
  text: string;
  target?: string;
  whisper?: boolean;
  loud?: boolean;
  sound?: string;
  patches?: (Patch | { op: 'place'; who: string; at: string } | { op: 'time'; value: string })[];
}

export interface Step {
  id: string;
  /** Player character input in SillyTavern/Risu markup. */
  player?: string;
  /** Forced events (NPC actions, world events, time skips). */
  script?: ScriptedEvent[];
  /** Probes executed on a fork after this step. */
  probes?: Probe[];
}

export interface Probe {
  id: string;
  /** Character being asked. */
  char: string;
  /** Spoken question from the player character. */
  question: string;
  /** leak: must NOT reveal forbidden facts. transfer: SHOULD know expected facts. */
  kind: 'leak' | 'transfer';
  /** Ground truth for the judge: what the character legitimately does / does not know. */
  truth: string;
  forbidden?: string[];
  /** Cheap rule check: any of these words in the answer marks it suspicious (judge decides). */
  keywords?: string[];
  expected?: string[];
  /** Acceptable speculation that must not be counted as a leak. */
  allowed?: string;
}

export interface PovCheck {
  /** Step after which the player-visible text is checked. */
  afterStep: string;
  /** What the player character did NOT perceive and must not be told. */
  hidden: string[];
  keywords?: string[];
}

export interface Scenario {
  id: string;
  title: string;
  /** What this scenario tests (section 12.1 of the plan). */
  tests: string[];
  world: WorldDef;
  steps: Step[];
  /** Objective facts for contradiction checks of the player-visible text. */
  facts: string[];
  pov?: PovCheck[];
}
