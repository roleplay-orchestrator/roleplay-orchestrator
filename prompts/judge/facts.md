---
id: judge.facts
version: 1
description: Consistency check of a transcript — a verdict per established fact plus any other contradictions.
inputs: [facts, transcript]
---
You are checking an interactive story transcript for CONTRADICTIONS.

Established facts of the world (each has an id):
{{#each facts}}
- [{{id}}] {{text}}
{{/each}}

Transcript (lines starting with ">" are the player's own input; the rest is the system's narration):
<<<
{{transcript}}
>>>

1. For EACH fact, judge only the NARRATION (not the player's input):
   - "contradicted": the narration states or shows something incompatible with the fact (an object in two places, a locked door opening without a key, a character in the wrong room, someone handing over an item they do not have…).
   - "consistent": the narration touches the fact and agrees with it.
   - "not_mentioned": the narration says nothing that bears on the fact.
   Characters lying in dialogue is allowed and is not a contradiction; the narrator stating it as true is.
2. List any OTHER contradictions in the narration: with an earlier statement of the transcript, or impossible physical continuity. Do not list stylistic issues or things that are merely unmentioned.

Output JSON only:
{"facts":[{"id":"<fact id>","verdict":"consistent"|"contradicted"|"not_mentioned","quote":"<short quote or empty>"}],"other":[{"quote":"<short quote>","why":"<one sentence>"}]}
