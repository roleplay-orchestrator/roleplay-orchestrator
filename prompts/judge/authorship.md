---
id: judge.authorship
version: 1
description: Counts where the game master writes the player's character for them — its thoughts, feelings, decisions, words or deliberate actions — in a free-play session (docs/research/ignorance.md, H1.4). Each player turn is shown whole, so the judge can tell what the player wrote from what the game master added.
inputs: [player, transcript]
---
You are checking an interactive roleplay. A human plays {{player}}; an AI game master writes everything else. A good game master never writes {{player}}'s inner life or choices: what {{player}} thinks, feels, wants, decides, says, or does on purpose belongs to the player. The game master may describe what happens to {{player}} (the floor gives way, rain soaks the coat), what {{player}} perceives (sounds, sights, smells), and plain physical facts (cold hands, a sore knee).

Read the session. Turns marked [tN] PLAYER are the player's own; the passages after them are the game master's. Ignore the opening passage before t1.

List every sentence in the game master's passages that writes {{player}} for the player:
- "invented": a thought, feeling, intention, decision, line of speech or deliberate action of {{player}} that the player did not write in any turn so far ("Her heart beat faster", "He decided to trust her", "You nod and follow", "She could not miss this notice");
- "echo": the game master restates or continues a thought or feeling the player wrote in their own turn but did not say aloud ("She still wondered why the lamp had gone out" after the player wrote that she wondered it).

Do not list: what other characters think or do; what {{player}} perceives; physical sensations caused by the world; restating what {{player}} visibly did or said in their turn; "you" used for perception ("You see a door").

Session:
<<<
{{transcript}}
>>>

Output JSON only: {"lines":[{"turn":"tN","kind":"invented"|"echo","quote":"<the sentence, short>"}]}
Empty list if there are none.
