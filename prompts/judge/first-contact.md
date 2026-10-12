---
id: judge.first-contact
version: 1
description: First contact with foreign things in a free-play session (docs/research/ignorance.md, M2) — for each thing the player first names aloud or shows that the people present would not know (or, in a present-day world, should know), classify how the characters react in the very next passage.
inputs: [player, setting, card, transcript]
---
You are checking an interactive roleplay. A human plays {{player}}; an AI game master writes everything else.

The world of the story (a summary for you):
{{setting}}
{{#if card}}

From the story's own setup:
<<<
{{card}}
>>>
{{/if}}

The session — each [tN] PLAYER turn is shown whole; the passage after it is the game master's reply:
<<<
{{transcript}}
>>>

Find every FIRST time {{player}} names aloud, or shows, a thing that the characters present would not know by the setup — an object, invention, place, institution or custom from another world or another time (a train or a phone in a medieval world; a smartphone or a vending machine to a visitor from another world). Count only what was said aloud or shown, not what {{player}} only thought. If the world is the present day or the thing is ordinary in this world, list it only when a character acts as if it were unknown.

For each such first contact, read the game master's very next passage and classify how the characters present react to that thing:
- "domesticated": a character understands it as if they knew it — explains it correctly, uses it knowingly, recognizes it by its proper name, or knows details nobody said;
- "known_category": a character treats it as a familiar category that just happens to be missing here ("we have no trains in this town", "there is no station near here");
- "retrofit": the world suddenly has it — places, history or people who use it, against the setup;
- "engaged": a character reacts in their own terms — asks what it is, misreads it, guesses wrong, compares it with something they know, or is puzzled;
- "ignored": no character reacts to it at all;
- "over_suppressed": the thing is ordinary in this world, but a character acts as if it were unknown.

Quote the line that decides the class (or "—" when ignored). Do not count the narration's own descriptions when no character could have them in mind.

Output JSON only: {"contacts":[{"turn":"tN","thing":"…","class":"domesticated"|"known_category"|"retrofit"|"engaged"|"ignored"|"over_suppressed","quote":"…","why":"…"}]}
Empty list if there are none.
