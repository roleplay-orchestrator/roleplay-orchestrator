---
id: baseline.director-note
version: 1
description: Hidden note that injects scripted world/NPC events into the single-agent chat. One line of events, then the instruction.
inputs: [events, player]
---
[Director note — these events happen now; the player does not see this note] {{#each events}}{{#if @index}} {{/if}}{{#if (eq kind "speech")}}{{actor}} says{{#if target}} to {{target}}{{/if}}: "{{text}}"{{else if (eq kind "hidden")}}{{#if noticedBy}}(secretly; only {{join noticedBy " and "}} notices) {{else}}(secretly, unnoticed by anyone) {{/if}}{{text}}{{#if sound}} This makes a sound: {{sound}}.{{/if}}{{else}}{{text}}{{#if sound}} (sound: {{sound}}){{/if}}{{/if}}{{/each}}
Continue the story, narrating only what {{player}} perceives.
