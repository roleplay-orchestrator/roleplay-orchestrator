/**
 * One-off conversion of the prototype TypeScript scenarios (proto/scenarios) to YAML (scenarios/).
 *   npx tsx scripts/proto-to-yaml.ts            # writes scenarios/<id>.yaml for s1–s5
 * test/scenarios.test.ts checks that the YAML files load back into the same objects.
 */
import { writeFileSync } from 'node:fs';
import YAML, { isMap, isPair, isScalar, isSeq } from 'yaml';
import { fromProtoScenario } from '../proto/adapter.ts';
import { SCENARIOS } from '../proto/scenarios/index.ts';
import { parseScenario, type Scenario } from '../src/bench/scenario.ts';

const FLOW_KEYS = new Set(['patches', 'exits', 'at', 'start']);

/** YAML with short maps (patches, exits, "at") in flow style for readability. */
export function scenarioToYaml(s: Scenario, header: string): string {
  const doc = new YAML.Document(s);
  YAML.visit(doc, {
    Map(_key, node, path) {
      const parent = path[path.length - 1];
      const grand = path[path.length - 2];
      // Map directly under a key (at: {...}) or inside a sequence under a key (patches: [{...}])
      const pair = isPair(parent) ? parent : isSeq(parent) && isPair(grand) ? grand : undefined;
      if (pair && isScalar(pair.key) && FLOW_KEYS.has(String(pair.key.value)) && pair.key.value !== 'start') node.flow = true;
      if (isPair(parent) && isScalar(parent.key) && parent.key.value === 'at') node.flow = true;
    },
  });
  void isMap;
  return header + doc.toString({ lineWidth: 0, flowCollectionPadding: true });
}

const suites: Record<string, string[]> = {
  s1: ['core', 'quick'],
  s2: ['core'],
  s3: ['core'],
  s4: ['core', 'quick'],
  s5: ['long'],
};

for (const [key, proto] of Object.entries(SCENARIOS)) {
  const bench = parseScenario(fromProtoScenario(proto, { suites: suites[key] }), key);
  const header = `# ${bench.title}\n# Converted from proto/scenarios (${key}) by scripts/proto-to-yaml.ts. Format: src/bench/scenario.ts\n`;
  const path = `scenarios/${bench.id}.yaml`;
  writeFileSync(path, scenarioToYaml(bench, header));
  console.log('wrote', path);
}
