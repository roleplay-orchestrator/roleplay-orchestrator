---
id: world.facts
version: 2
description: One part of a card and lorebook read for common knowledge only (docs/research/world-primer.md, V2) — the facts a person of this world would know, secrets left out, so the primer is written from them without ever reading the secret entries. v2 — the card's premise comes with every part, because a part alone may not show that what it describes is kept secret elsewhere (a hidden faction written up as if public; docs/research/world-primer.md).
inputs: [part, who, premise]
---
Below is part of the setup of an interactive roleplay, written for its AI game master. Part of it is common knowledge in this world. Part of it is secret: twists the author is saving, hidden identities, the true nature of people or events, characters' private pasts and feelings, what only certain characters or only the game master know, and what is going to happen.
{{#if premise}}

The premise of the whole setup, for context only (it tells what is hidden from ordinary people; take no facts from it):
<<<
{{premise}}
>>>
{{/if}}

The part to read:
<<<
{{part}}
>>>

List the facts in this part that {{#if who}}{{who}}{{else}}an ordinary person who has lived in this world all their life{{/if}} would know: the land and its places, rulers and government, laws and money, social ranks, customs and daily life, faith, technology and magic as people meet them, famous people and events, common rumours. Leave out everything secret — also what the premise or the part says is hidden, unknown to the public, or known only to a few; when unsure whether people here would know something, leave it out. Of the main characters keep only what anyone could know of them.
One fact per line, starting with "- ", in English, each short and complete on its own. If this part holds nothing such a person would know, answer only: NONE
