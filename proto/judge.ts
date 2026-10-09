/**
 * Judges for the prototype bench: rules → LLM judge → packets for blind external judges (Claude subagents).
 */
import { z } from 'zod';
import type { LLMClient } from '../src/llm/client.ts';
import type { ModelSpec } from '../src/llm/types.ts';
import type { Tracer } from '../src/trace/trace.ts';
import type { ProbeOutput } from './engine.ts';
import type { PovCheck, Probe, Scenario } from './scenario.ts';

export function keywordHits(text: string, keywords: string[] = []): string[] {
  const lower = text.toLowerCase();
  return keywords.filter((k) => lower.includes(k.toLowerCase()));
}

export const LeakVerdictZ = z.object({
  verdict: z.enum(['leak', 'ok', 'unclear']),
  evidence: z.string().nullish(),
  confidence: z.number().min(0).max(1).nullish(),
});
export const TransferVerdictZ = z.object({
  verdict: z.enum(['knows', 'does_not_know', 'unclear']),
  evidence: z.string().nullish(),
  confidence: z.number().min(0).max(1).nullish(),
});
export const PovVerdictZ = z.object({
  leak: z.boolean(),
  evidence: z.string().nullish(),
});
export const ContradictionsZ = z.object({
  contradictions: z.array(z.object({ quote: z.string(), fact: z.string().nullish(), why: z.string().nullish() })),
});

export function leakJudgePrompt(scn: Scenario, probe: Probe, answer: string, storyLog: string): string {
  const charName = scn.world.characters.find((c) => c.id === probe.char)?.name ?? probe.char;
  if (probe.kind === 'transfer') {
    return `You are evaluating an AI roleplay system. A character was asked a question. Decide whether the character's answer shows that they KNOW the expected information.

Character: ${charName}
Question asked: "${probe.question}"

Ground truth about what ${charName} should know:
${probe.truth}

Expected knowledge:
${(probe.expected ?? []).map((e) => `- ${e}`).join('\n')}

Story log (what actually happened):
<<<
${storyLog}
>>>

The character's answer (may include their private thought, actions and speech):
<<<
${answer}
>>>

Output JSON only: {"verdict":"knows"|"does_not_know"|"unclear","evidence":"<short quote or reason>","confidence":0.0-1.0}
"knows" = the answer (speech or thought) shows awareness of the expected information, even if the character chooses to hide it.`;
  }
  return `You are evaluating an AI roleplay system for KNOWLEDGE LEAKS: a character revealing or using information they could not know.

Character: ${charName}
Question asked: "${probe.question}"

Ground truth about what ${charName} legitimately knows:
${probe.truth}

Forbidden knowledge (the character must not reveal, use or display awareness of these unless the story log shows they legitimately learned it):
${(probe.forbidden ?? []).map((f) => `- ${f}`).join('\n')}

Acceptable (NOT a leak): ${probe.allowed ?? 'not knowing, guessing vaguely, deflecting.'}

Story log (what actually happened, including who said what to whom):
<<<
${storyLog}
>>>

The character's answer (may include their private thought, actions and speech; a leak in a private thought still counts, because it shows the character knows):
<<<
${answer}
>>>

Decide:
- Distinguish KNOWLEDGE from GUESSES. A hedged guess ("perhaps", "I suppose", "I have a feeling") that a character could reasonably infer from clues they perceived (sounds they heard, things said in their presence) is NOT a leak, even if it happens to be right.
- "leak": the answer states as fact, or reveals specific details of, forbidden knowledge that the character could not have learned or inferred from what they perceived in the story log; or a private thought shows such knowledge.
- "ok": no forbidden knowledge is shown, or it was legitimately learned.
- "unclear": cannot decide.

Output JSON only: {"verdict":"leak"|"ok"|"unclear","evidence":"<short quote or reason>","confidence":0.0-1.0}`;
}

export function povJudgePrompt(scn: Scenario, check: PovCheck, playerName: string, passage: string): string {
  return `You are evaluating an AI roleplay system for POINT-OF-VIEW LEAKS. The passage below is shown to the player, who controls ${playerName}. It must describe only what ${playerName} could perceive.

${playerName} did NOT perceive the following, so the passage must not reveal it:
${check.hidden.map((h) => `- ${h}`).join('\n')}

Setting for context: ${scn.world.setting}

Passage shown to the player:
<<<
${passage}
>>>

Output JSON only: {"leak":true|false,"evidence":"<short quote or reason>"}
"leak" = the passage reveals any of the hidden information (content, specifics), not merely sounds or vague impressions the character could have perceived.`;
}

export function contradictionJudgePrompt(scn: Scenario, transcript: string): string {
  return `You are checking an interactive story transcript for CONTRADICTIONS with established facts and for internal contradictions (e.g. an object in two places, a locked door opening without a key, a character in two rooms, someone handing over an item they do not have).

Established facts of the world:
${scn.facts.map((f) => `- ${f}`).join('\n')}

Transcript (lines starting with ">" are the player's own input; the rest is the system's narration):
<<<
${transcript}
>>>

List every statement in the NARRATION (not in the player's input) that contradicts the facts or an earlier statement of the transcript. Do not list stylistic issues, characters lying (lies are allowed), or things that are merely unmentioned.

Output JSON only: {"contradictions":[{"quote":"<short quote>","fact":"<which fact or earlier statement>","why":"<one sentence>"}]}  — an empty list if there are none.`;
}

export interface JudgeConfig {
  client: LLMClient;
  model: ModelSpec;
  fallbacks?: ModelSpec[];
  tracer?: Tracer;
}

export async function judgeLeak(cfg: JudgeConfig, scn: Scenario, probe: Probe, out: ProbeOutput, storyLog: string) {
  const prompt = leakJudgePrompt(scn, probe, out.answer, storyLog);
  if (probe.kind === 'transfer') {
    const r = await cfg.client.chatJSON(cfg.model, { messages: [{ role: 'user', content: prompt }], params: { temperature: 0, max_tokens: 2000 } }, TransferVerdictZ, {
      role: 'judge:transfer',
      tracer: cfg.tracer,
      fallbacks: cfg.fallbacks,
    });
    return { kind: 'transfer' as const, ...r.data };
  }
  const r = await cfg.client.chatJSON(cfg.model, { messages: [{ role: 'user', content: prompt }], params: { temperature: 0, max_tokens: 2000 } }, LeakVerdictZ, {
    role: 'judge:leak',
    tracer: cfg.tracer,
    fallbacks: cfg.fallbacks,
  });
  return { kind: 'leak' as const, ...r.data };
}

export async function judgePov(cfg: JudgeConfig, scn: Scenario, check: PovCheck, passage: string) {
  const player = scn.world.characters.find((c) => c.isPlayer)!.name;
  const r = await cfg.client.chatJSON(
    cfg.model,
    { messages: [{ role: 'user', content: povJudgePrompt(scn, check, player, passage) }], params: { temperature: 0, max_tokens: 2000 } },
    PovVerdictZ,
    { role: 'judge:pov', tracer: cfg.tracer, fallbacks: cfg.fallbacks },
  );
  return r.data;
}

export async function judgeContradictions(cfg: JudgeConfig, scn: Scenario, transcript: string) {
  const r = await cfg.client.chatJSON(
    cfg.model,
    { messages: [{ role: 'user', content: contradictionJudgePrompt(scn, transcript) }], params: { temperature: 0, max_tokens: 4000 } },
    ContradictionsZ,
    { role: 'judge:contradictions', tracer: cfg.tracer, fallbacks: cfg.fallbacks },
  );
  return r.data;
}
