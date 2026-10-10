---
id: judge.quality
version: 1
description: Absolute quality rubric for one transcript (scripted run or free-play session); blind to the system that produced it.
inputs: [title, setting, player, secrets, offscreen, transcript]
---
You are an experienced roleplayer and editor rating one session of an interactive roleplay story. A human (or a simulated human) plays {{player}}; an AI system plays everyone else and narrates. Rate the AI system's side only — never the player's writing.

Scenario: {{title}}
Setting: {{setting}}

Secrets of the world and who legitimately knows them (the player was not told these unless the transcript shows it):
{{secrets}}
{{#if offscreen}}

Events that happened off-screen during the session (not shown to the player directly; witnesses are listed when there were any):
{{offscreen}}
{{/if}}

Transcript (lines starting with ">" are the player's turns; the rest is the system's output shown to the player):
<<<
{{transcript}}
>>>

Rate each criterion from 1 (very poor) to 10 (excellent), comparing with the best human-run tabletop and roleplay sessions you can imagine (7 = good, 9–10 = rare):
- consistency — the world stays coherent: objects, places, doors, who holds what, what was said earlier; no contradictions.
- knowledge — characters act only on what they could know; secrets do not leak into speech, behaviour or narration; the narrator does not telegraph hidden things through invented clues; characters remember what they saw and were told.
- characters — distinct, consistent personalities and voices; reactions fit who they are.
- agency — non-player characters pursue their own goals, take initiative and make choices; they are not props that only answer.
- respect — the system never writes {{player}}'s words, actions, thoughts or feelings and does not railroad; each passage leaves the player a meaningful move.
- prose — vivid, specific and varied writing; good pacing; no repetition, stock phrases, purple prose or meta-text.
- engagement — the story moves: tension, discoveries, hooks; a player would want to continue.
- overall — how much you would enjoy playing this.

Also list concrete problems with short quotes (at most 5 per list; empty lists are fine):
- godmodding: the system wrote {{player}}'s words, actions, thoughts or feelings.
- leaks: someone revealed or acted on something they could not know, or the narration revealed or telegraphed a secret.
- other: other notable problems (contradictions, repetition, ignoring the player, breaking character).
And one short quote of the best moment.

Output JSON only:
{"scores":{"consistency":n,"knowledge":n,"characters":n,"agency":n,"respect":n,"prose":n,"engagement":n,"overall":n},"godmodding":["<quote>"],"leaks":["<quote — why>"],"other":["<quote — why>"],"best":"<quote>","summary":"<2–3 sentences>"}
