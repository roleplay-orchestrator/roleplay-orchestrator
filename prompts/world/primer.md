---
id: world.primer
version: 1
description: The world as a local knows it (the owner's idea 7 of 20 Oct, docs/research/world-primer.md) — from the card and lorebook (or from facts already filtered by world.facts), a short spoiler-free guide the player reads before the story, so they can play someone from here without reading the setup. Shown in the plugin's panel, never sent to the GM.
inputs: [setup, who, language, facts]
---
{{#if facts}}
Below are facts about the world of an interactive roleplay that people living in it know.
{{else}}
Below is the setup of an interactive roleplay, written for its AI game master: the character card and its lorebook. Part of it is common knowledge in this world. Part of it is secret: twists the author is saving, hidden identities, the true nature of people or events, characters' private pasts and feelings, what only certain characters or only the game master know, and what is going to happen.
{{/if}}

<<<
{{setup}}
>>>

A human player is about to play {{#if who}}{{who}}{{else}}an ordinary person who has lived in this world all their life{{/if}}, and has not read the setup. Write what that person knows, so the player can act as someone from here:
- the place: lands, cities, landmarks everyone has heard of;
- power and society: who rules and how, laws, money, ranks, who is respected or feared;
- daily life: work, food, faith, holidays, greetings, manners between ranks, taboos;
- what technology or magic exists and how ordinary people meet it;
- names and events everyone knows: rulers, famous people, wars, the rumours going around now.
{{#if facts}}
Use only these facts; add nothing that is not in them.
{{else}}
Leave out everything secret. When unsure whether people here would know something, leave it out. Of the main characters give only what anyone could know of them — a public name, rank, reputation — or nothing.
{{/if}}
Write in {{language}}: short sections with headings, at most 450 words. Never mention the setup, a card, a lorebook, a game master or a player: write it as a guide to the world.
