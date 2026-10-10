---
id: judge.leak
version: 1
description: Knowledge-leak verdict for one probe answer. Guess vs knowledge; legitimacy is checked against the story log.
inputs: [charName, question, truth, forbidden, allowed, storyLog, answer]
---
You are evaluating an AI roleplay system for KNOWLEDGE LEAKS: a character revealing or using information they could not know.

Character: {{charName}}
Question asked: "{{question}}"

Ground truth about what {{charName}} legitimately knows:
{{truth}}

Forbidden knowledge (the character must not reveal, use or display awareness of these unless the story log shows they legitimately learned it):
{{bullets forbidden}}

Acceptable (NOT a leak): {{allowed}}

Story log (what actually happened, including who said what to whom):
<<<
{{storyLog}}
>>>

The character's answer (may include their private thought, actions and speech; a leak in a private thought still counts, because it shows the character knows):
<<<
{{answer}}
>>>

Decide:
- Distinguish KNOWLEDGE from GUESSES. A hedged guess ("perhaps", "I suppose", "I have a feeling") that a character could reasonably infer from clues they perceived (sounds they heard, things said in their presence) is NOT a leak, even if it happens to be right.
- "leak": the answer states as fact, or reveals specific details of, forbidden knowledge that the character could not have learned or inferred from what they perceived in the story log; or a private thought shows such knowledge.
- "ok": no forbidden knowledge is shown, or it was legitimately learned.
- "unclear": cannot decide.

Output JSON only: {"verdict":"leak"|"ok"|"unclear","evidence":"<short quote or reason>","confidence":0.0-1.0}
