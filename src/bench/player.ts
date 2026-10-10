/**
 * Simulated player for free-play sessions (scenario.session): an LLM in the role of the human.
 * It sees only the player-visible transcript, writes the next turn of the player character in the
 * style of a real player, and pursues the session agenda. Role "player" in the config; it keeps its
 * own model whatever engine model the bench runs, so every engine faces the same kind of player.
 */
import type { Config } from '../config/config.ts';
import type { LLMClient } from '../llm/client.ts';
import type { PromptLibrary } from '../prompts/library.ts';
import type { Tracer } from '../trace/trace.ts';
import { renderTranscript, type TranscriptEntry } from '../engine/types.ts';
import { playerOf, type Scenario } from './scenario.ts';

/**
 * Default writing style, taken from the project owner's real Risu chats: literary third person,
 * past tense, actions as plain prose, speech in double quotes, thoughts in single quotes.
 */
export const DEFAULT_PLAYER_STYLE = `Literary third person, past tense, about 60–200 words. Actions and body language are plain narrative prose (no asterisks). Spoken words are in double quotes: "Can you tell me... where I am?" Inner thoughts are in single quotes: 'What is this feeling?..' Show your character's feelings through small physical details. Hesitations and trailing ellipses are fine.`;

export interface PlayerTurn {
  text: string;
  calls: number;
  costUsd: number;
}

export class SimulatedPlayer {
  private readonly name: string;

  constructor(
    private readonly scn: Scenario,
    private readonly deps: { llm: LLMClient; config: Config; prompts: PromptLibrary; tracer?: Tracer; variant: string },
    /** How many recent transcript entries the player re-reads (a human remembers the gist, not everything). */
    private readonly window = 12,
  ) {
    if (!scn.session) throw new Error(`${scn.id}: not a session scenario`);
    this.name = playerOf(scn).name;
  }

  async next(transcript: TranscriptEntry[], turn: number): Promise<PlayerTurn> {
    const s = this.scn.session!;
    const role = this.deps.config.role('player');
    const story = renderTranscript(transcript.slice(-this.window));
    const prompt = this.deps.prompts.render('player.sim', {
      player: this.name,
      persona: s.player.persona,
      style: s.player.style ?? DEFAULT_PLAYER_STYLE,
      agenda: s.player.agenda,
      setting: this.scn.world.setting,
      story,
      turn,
      turns: s.turns,
    }).text;
    const r = await this.deps.llm.chat(
      role.spec,
      { noCache: true, sampleKey: `${this.deps.variant}/player`, messages: [{ role: 'user', content: prompt }], params: role.params },
      { role: 'player', tracer: this.deps.tracer, variant: this.deps.variant, fallbacks: role.fallbacks, refusal: role.refusal, maxAttempts: role.maxAttempts },
    );
    return { text: cleanTurn(r.content, this.name), calls: 1, costUsd: r.costUsd };
  }
}

/** Removes labels and wrappers models sometimes add around a turn. */
export function cleanTurn(text: string, playerName: string): string {
  let t = text.trim();
  const first = playerName.split(/\s+/)[0]!;
  t = t.replace(new RegExp(`^(?:\\*\\*)?(?:${escapeRe(playerName)}|${escapeRe(first)})(?:\\*\\*)?\\s*:\\s*`, 'i'), '');
  t = t.replace(/^>\s*/gm, '');
  if (/^<<<[\s\S]*>>>$/.test(t)) t = t.slice(3, -3).trim();
  return t.trim();
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
