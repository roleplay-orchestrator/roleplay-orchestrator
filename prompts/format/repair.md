---
id: format.repair
version: 2
description: The format keeper (docs/research/format-keeper.md) — the game master's reply lacks output elements the story's rules require (image tags, HUD lines, …); add them without changing a word of the reply, as insertions after numbered paragraphs. v2 — one element per insertion.
inputs: [rules, reply, missing]
---
An AI game master wrote the reply below in an interactive roleplay. The story's rules require output elements that the reply lacks. You add them. You never change, remove or retell the reply's own words.

The rules for these elements:
<<<
{{rules}}
>>>

The reply, paragraphs numbered:
<<<
{{reply}}
>>>

Missing or possibly missing:
{{missing}}

For each of them:
- required in every reply: add it, filled in from what happens in the reply;
- required on a condition: add it only where the condition happens in the reply (an image or expression tag goes where a character's expression, posture or situation clearly changes); add none if it never happens;
- use only the names, tags and values the rules allow, spelled exactly; fill fields from the reply and the story, never invent events.
Put each insertion after the paragraph where the rules place it (0 = before the first paragraph); what belongs at the end goes after the last paragraph. One element per insertion: several insertions may share a paragraph number.

Output JSON only: {"insertions":[{"after":<paragraph number>,"text":"<the element exactly as it should appear>"}]}
Empty list if nothing should be added.
