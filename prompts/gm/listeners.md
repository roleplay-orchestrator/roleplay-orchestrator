---
id: gm.listeners
version: 2
description: Read for the turn desk (docs/research/ignorance.md, M1) — who in this story can perceive the player character's thoughts (a voice in the head, a telepath, a system answering thoughts, a god reading minds). v2 — whether they perceive every thought or only thoughts addressed to them (a telepath who reads minds hears the cut thoughts in a marked block; thoughts addressed to a voice in the head stay like speech); the setup may come in parts (card, lore entries, the opening, the player's own settled points).
inputs: [player, card]
---
Below is the setup of an interactive roleplay, or a part of it. A human plays {{player}}; an AI game master plays everyone else.

<<<
{{card}}
>>>

Does anyone in this story perceive {{player}}'s thoughts? For example: a voice or skill inside {{player}}'s head that answers thoughts, a telepath, a status window or "system" that responds to what {{player}} thinks, a god or spirit who reads minds, a familiar bound to {{player}}'s mind. Count only what this setup states or clearly implies, not what might happen later. Ordinary people who can only guess from faces and words do not count.

For each, "hears":
- "all" — they perceive whatever {{player}} thinks or feels, wanted or not (a telepath, a mind reader), perhaps only within some range or condition: say it in "how";
- "addressed" — they perceive only thoughts {{player}} directs at them (a voice in the head, a bond spoken through, a system that answers commands).
Only {{player}}'s thoughts count: someone who reads other people's minds but not {{player}}'s does not. Sensing moods or desires from closeness or faces is not perceiving thoughts.

Output JSON only: {"listeners":[{"name":"<who>","hears":"all"|"addressed","how":"<a few words: how and when they perceive the thoughts>"}]}
Empty list if nobody does.
