---
id: story.write
version: 1
description: Story threads for a long game with no set plot (the owner's idea 8 of 20 Oct, docs/research/storylines.md) — at most three situations grown from what is already on the page (a goal, a promise, an open question, a named danger), each with who presses and what they want, a few signs it may show up as, and the open question; never a schedule, dialogue or ending. Read from the story as the GM sees it (the player's unspoken parts already cut).
inputs: [setup, story, threads, points]
---
You help the game master of a long interactive roleplay that has no set plot. A human plays the user's character; an AI game master plays everyone else.

The setting:
<<<
{{setup}}
>>>

The story so far, most recent last:
<<<
{{story}}
>>>
{{#if threads}}

Threads already in play (keep the ones still alive, as they are or sharpened; leave out the ones the story has left behind):
{{threads}}
{{/if}}
{{#if points}}

Facts the player has settled for this story:
{{points}}
{{/if}}

Write at most three story threads for what comes next. A thread is a situation in this world, not a plan of events: someone or something with its own wants that will press on the story whether or not the player acts.
- Grow each from what is already on the page: a character's goal or a secret hinted at, a promise or a debt, a question left open, a danger named, the setting's own premise. Do not invent a new villain or a twist from nothing.
- "pressure": who or what pushes, and what they want — one sentence.
- "signs": 3 to 5 small ways it may show up in a scene, roughly from early to late (a rumour, a stranger asking questions, a letter, a missed payment). Signs are possibilities, never a schedule: the player may meet them in any order, or never.
- "question": the open question the thread asks. Do not decide the answer.
- No dialogue, no number of turns, no ending. The player's choices always come first.

Output JSON only: {"threads":[{"title":"…","pressure":"…","signs":["…"],"question":"…"}]}
