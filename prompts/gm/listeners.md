---
id: gm.listeners
version: 1
description: Read once per session for the turn desk (docs/research/ignorance.md, M1 v3) — who in this story can perceive the player character's thoughts (a voice in the head, a telepath, a system answering thoughts, a god reading minds), so the desk does not cut thoughts addressed to them.
inputs: [player, card]
---
Below is the setup of an interactive roleplay. A human plays {{player}}; an AI game master plays everyone else.

<<<
{{card}}
>>>

Does anyone in this story perceive {{player}}'s thoughts? For example: a voice or skill inside {{player}}'s head that answers thoughts, a telepath, a status window or "system" that responds to what {{player}} thinks, a god or spirit who reads minds, a familiar bound to {{player}}'s mind. Count only what this setup states or clearly implies, not what might happen later. Ordinary people who can only guess from faces and words do not count.

Output JSON only: {"listeners":[{"name":"<who>","how":"<a few words: how they perceive the thoughts and whether only thoughts addressed to them>"}]}
Empty list if nobody does.
