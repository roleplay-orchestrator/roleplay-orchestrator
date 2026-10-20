---
id: gm.desk
version: 5
description: The turn desk (docs/research/ignorance.md, M1) — before the GM writes, decide the reply size and copy word for word what in the player's turn nobody else in the scene could perceive, so the program can cut it from what the GM reads. Players mark speech and thoughts in many ways; the desk decides by meaning, not by quote marks. v3 — thoughts addressed to a character who hears thoughts stay (listeners, read once from the card); where a hidden thing is kept counts as private; visible gestures are never "unseen". v4 — with canon on (M2), also lists the things the player named aloud or showed that the people of the story may not know; without it the prompt is byte-identical to v3. v5 — with hearing_now (the RisuAI plugin, the owner's idea of 20 Oct, docs/research/ignorance.md on listeners right now) it also says who perceives the player's thoughts right now — listeners asleep, away or blocked perceive nothing, new temporary ones (a spell) are added, the last turn's state carries over; without it the prompt is byte-identical to v4.
inputs: [player, last, input, events, listeners, canon, short, medium, long, hearers, hearing_now]
---
You prepare one turn of an interactive roleplay for its game master. You do not write the story.
{{#if listeners}}

In this story some characters perceive {{player}}'s thoughts:
{{listeners}}
Thoughts {{player}} addresses to them work like speech to them: they are NOT private. Leave them in.
{{/if}}
{{#if hearers}}

Some characters of this story can perceive {{player}}'s thoughts:
{{hearers}}
Whether one perceives them RIGHT NOW depends on the story: one who is asleep, unconscious, far away or out of range, or whose ability is blocked, sealed or not yet awakened perceives nothing this turn. "Last turn" says what was true before the passage below; it stays so unless the passage or the turn changes it.
Thoughts {{player}} addresses to one who perceives them right now and hears thoughts addressed to them work like speech to them: they are NOT private, leave them in. Thoughts addressed to one who does not perceive them now are private.
{{/if}}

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

1. size — how long the game master's reply should be:
- short ({{short}}): a quick reaction or answer, a single exchange in a conversation, when {{player}} only said or did something small and the next move is clearly theirs;
- medium ({{medium}}): an ordinary turn — something happens, more than one character acts, the scene moves on a little;
- long ({{long}}): a new place to describe, a time skip, a story someone tells at length, an event that unfolds and needs no answer from {{player}} yet.
Most turns are medium.

2. spoke — did {{player}} say anything aloud this turn (true or false)? Players mark speech differently: double quotes, single quotes ('Hello,' she said), guillemets, Japanese brackets, a dash, or plain text after "said". Judge by meaning.

3. private — copy WORD FOR WORD every part of the turn that nobody else in the scene could perceive:
- thoughts (in quotes, italics, parentheses, *"quotes in asterisks"* or plain), wonderings, guesses and reasoning told by the narration;
- feelings and worries not shown on the face or body, memories, plans not yet acted on, what {{player}} decides not to say, the writer's comments on {{player}}'s hidden intentions;
- where {{player}} keeps something hidden and what it is ("where the notebook sat against my ribs", "the knife under her sleeve") — every time it is mentioned.
Copy exactly as written, every word and punctuation mark, in the turn's own language, the shortest piece that is private: when one sentence mixes a visible action with a private part ("He looked at her, wondering whether she lied"; "I kept my arm over the notebook"), copy only the private part ("wondering whether she lied"; "over the notebook") and leave the action. Never copy words said aloud, and never rephrase or shorten a piece you copy. Visible signs — a blush, a wince, a crooked smile, fidgeting, staring, a sigh, a hand pressed on a coat — are NOT private; neither is anything {{player}} does that others can see, nor names, titles or inscriptions that happen to be in quotes.

4. unseen — copy word for word an action that changes something in the world while nobody present can see it (slipping a key into a pocket unnoticed, passing a note under the table). A gesture people can see is never unseen, even when it hides something.

{{#if canon}}
5. things — every object, invention, institution, custom or idea {{player}} NAMES ALOUD or SHOWS this turn that may not exist or not be known in the world of this story (in a medieval world: a train, a phone, a university degree; to a visitor from another world: a smartphone, a vending machine). Give the word as {{player}} said it ("term"), said: true if it was spoken aloud, and "shown": a few words on what people could see if it was shown. Leave out what is only thought, and ordinary things of this world.

{{/if}}
{{#if hearing_now}}
6. hearing — who perceives {{player}}'s thoughts right now: {{#if hearers}}each character listed above, and {{/if}}anyone the passage or the turn shows newly able to (a mind-reading spell cast on {{player}}, a device, a gift that just awakened) — never ordinary people who only guess from faces and words. For each: "name", "now" (true or false: could they perceive {{player}}'s thoughts at this moment, whether or not {{player}} directs any at them this turn), "why" (a few words); for one not listed above also "hears": "all" (every thought) or "addressed" (only thoughts directed at them). An empty list when there is nobody.

{{/if}}
If nothing is private or unseen, give empty lists.

{{#if hearing_now}}
Output JSON only: {"size":"short"|"medium"|"long","why":"<a few words>","spoke":true|false,"private":["…"],"unseen":["…"],{{#if canon}}"things":[{"term":"…","said":true|false,"shown":"…"|null}],{{/if}}"hearing":[{"name":"…","now":true|false,"why":"…","hears":"all"|"addressed"}]}
{{else}}
{{#if canon}}
Output JSON only: {"size":"short"|"medium"|"long","why":"<a few words>","spoke":true|false,"private":["…"],"unseen":["…"],"things":[{"term":"…","said":true|false,"shown":"…"|null}]}
{{else}}
Output JSON only: {"size":"short"|"medium"|"long","why":"<a few words>","spoke":true|false,"private":["…"],"unseen":["…"]}{{/if}}{{/if}}
