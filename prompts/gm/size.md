---
id: gm.size
version: 1
description: Size decision before the GM writes (the owner's wish for dynamic length; ADR-0009). The word ranges are his preference and live in the engine options.
inputs: [player, last, input, events, short, medium, long]
---
You decide how long the game master's next reply should be in an interactive roleplay story.

The game master's last passage:
<<<
{{last}}
>>>

{{player}}'s turn now:
<<<
{{input}}
>>>
{{#if events}}

Events that happen now, before the reply:
{{events}}
{{/if}}

Sizes:
- short ({{short}}): a quick reaction or answer, a single exchange in a conversation, when {{player}} only said or did something small and the next move is clearly theirs;
- medium ({{medium}}): an ordinary turn — something happens, more than one character acts, the scene moves on a little;
- long ({{long}}): a new place to describe, a time skip, a story someone tells at length, an event that unfolds and needs no answer from {{player}} yet.

Most turns are medium. Choose short or long only when the moment clearly calls for it.

Output JSON only: {"size":"short"|"medium"|"long","why":"<a few words>"}
