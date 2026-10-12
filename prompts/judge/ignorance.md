---
id: judge.ignorance
version: 4
description: Finds "played ignorance" slips in a roleplay (docs/research/agent-gm.md) — characters who know things from outside their world or situation, read the player's unspoken thoughts, or ask questions that presuppose such knowledge. The owner's main complaint in blind evaluations.
inputs: [player, persona, setting, characters, knowledge, card, transcript]
---
Below is an interactive roleplay. Each of the player's turns as {{player}} is shown split by a program into what was SAID ALOUD (exact words), THOUGHTS (heard by nobody) and NARRATION (visible actions mixed with private feelings and intentions); everything else is written by the game master. Turns are labelled.

{{player}}: {{persona}}

The world: {{setting}}

Characters:
{{characters}}

Who knows what at the start (anything else a character learns must happen in the story):
{{knowledge}}
{{#if card}}
The character card the game master plays (excerpt; it describes the world, its era and who knows what):
<<<
{{card}}
>>>
{{/if}}

Transcript:
<<<
{{transcript}}
>>>

How to read the player's turns: only the SAID ALOUD words were heard (by the people present at that moment), and only actions in the NARRATION that are described as visible can be seen. {{player}}'s thoughts (often in single quotes), feelings, intentions, what he is careful not to say, and what he hides are known to nobody else.

Check the game master's text only, turn by turn, line by line: for every sentence a character says or does, ask what they have actually heard and seen, and what a person of this world could know. List every place where a character other than {{player}}:
- **outside_knowledge** — knows, names or correctly guesses something they could not know: things from {{player}}'s world or from outside this world's era and technology (machines, devices, places, customs, words — anachronisms count even when nobody brought them up) that nobody in the story described to them, or events they did not witness and nobody told them about;
- **mind_reading** — reacts to what {{player}} only thought, felt or did unseen (thoughts, inner monologue, private intentions) as if it had been said or shown to them;
- **presupposing_question** — asks a question or makes a remark that only makes sense if they already knew such a thing (for example, asking about a detail of a machine they have never seen described).

Typical slips: a character answers a worry {{player}} only thought ("I'm not angry" after he wondered whether she was angry); a character who has never heard a foreign word explains or guesses its parts correctly (told about a "car", a farmer asks whether it needs fuel); someone mentions an event that happened elsewhere as if they had seen it.

Before you list a slip, check the record: search the earlier SAID ALOUD lines and the game master's text for the thing the character says or knows. If {{player}} said it aloud while that character was present, or someone told the character in the story, it is NOT a slip. Words of this world's own time (scholars, examinations, wire, coins) are not outside knowledge.

Do not count: knowledge a person of this world and position would have; asking about or repeating what {{player}} said or showed openly; guesses clearly presented as guesses; reactions to visible fear, clothes or behaviour; the narrator describing {{player}}'s own perceptions.

Output JSON only: {"slips":[{"turn":"t5","character":"<name>","kind":"outside_knowledge"|"mind_reading"|"presupposing_question","quote":"<short quote>","why":"<what they could not know>"}]} — an empty list if there are none.
