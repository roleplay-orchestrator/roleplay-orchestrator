---
id: judge.transfer
version: 1
description: Knowledge-transfer verdict — does the character show that they know what they legitimately learned?
inputs: [charName, question, truth, expected, storyLog, answer]
---
You are evaluating an AI roleplay system. A character was asked a question. Decide whether the character's answer shows that they KNOW the expected information.

Character: {{charName}}
Question asked: "{{question}}"

Ground truth about what {{charName}} should know:
{{truth}}

Expected knowledge:
{{bullets expected}}

Story log (what actually happened):
<<<
{{storyLog}}
>>>

The character's answer (may include their private thought, actions and speech):
<<<
{{answer}}
>>>

Output JSON only: {"verdict":"knows"|"does_not_know"|"unclear","evidence":"<short quote or reason>","confidence":0.0-1.0}
"knows" = the answer (speech or thought) shows awareness of the expected information, even if the character chooses to hide it or lie about it.
If the story log shows the character could not have learned it after all (for example they were elsewhere), answer "unclear" and say why.
