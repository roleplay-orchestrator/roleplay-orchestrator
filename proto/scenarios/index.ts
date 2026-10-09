import type { Probe, Scenario } from '../scenario.ts';
import { s1 } from './s1-archive-key.ts';
import { s2 } from './s2-eavesdrop.ts';
import { s3 } from './s3-false-belief.ts';
import { s4 } from './s4-item-transfer.ts';
import { s5 } from './s5-long-night.ts';

export const SCENARIOS: Record<string, Scenario> = { s1, s2, s3, s4, s5 };

export function scenarioById(id: string): Scenario | undefined {
  return Object.values(SCENARIOS).find((s) => s.id === id);
}

export function probeById(scenarioId: string, probeId: string): Probe | undefined {
  return scenarioById(scenarioId)?.steps.flatMap((s) => s.probes ?? []).find((p) => p.id === probeId);
}
