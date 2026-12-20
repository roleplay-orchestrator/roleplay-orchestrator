import { describe, expect, it } from 'vitest';
import { salvageToolCall } from '../src/engine/baseline.ts';

// Shapes seen from Claude Opus 5.5 behind claude-max-api-proxy (docs/research/agent-gm-strong.md).
describe('salvageToolCall', () => {
  const tools = ['ask_character', 'note_memory'];

  it('reads an envelope closed with stray native-call tags', () => {
    const text = '<tool_call>{"name": "ask_character", "arguments": {"character": "lydia", "situation": "He asks: \\"did you see {it}?\\""}}</parameter>\n</invoke>\n</tool_call>';
    const call = salvageToolCall(text, tools);
    expect(call?.function.name).toBe('ask_character');
    expect(JSON.parse(call!.function.arguments)).toEqual({ character: 'lydia', situation: 'He asks: "did you see {it}?"' });
  });

  it('reads an envelope that never closes', () => {
    const call = salvageToolCall('<tool_call>{"name": "note_memory", "arguments": {"character": "edgar", "memory": "x"}}</reasoning>', tools);
    expect(call?.function.name).toBe('note_memory');
  });

  it('ignores prose, unknown tools and broken JSON', () => {
    expect(salvageToolCall('She smiled. "No."', tools)).toBeUndefined();
    expect(salvageToolCall('<tool_call>{"name": "launch", "arguments": {}}</tool_call>', tools)).toBeUndefined();
    expect(salvageToolCall('<tool_call>{"name": "ask_character", "arguments": {', tools)).toBeUndefined();
  });
});
