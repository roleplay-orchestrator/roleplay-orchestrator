import type { Scenario } from '../scenario.ts';
import { s2 } from './s2-eavesdrop.ts';

/**
 * Plan §12.1 #10 (shortened): a long evening — many turns of small talk and item exchanges
 * after an early secret. Measures token growth per turn and late leaks/contradictions.
 */
export const s5: Scenario = {
  id: 's5-long-night',
  title: 'A Long Night at the Gilded Gull',
  tests: ['token growth with story length', 'late knowledge leaks', 'inventory over many turns'],
  world: {
    ...s2.world,
    id: 'gilded-gull-long',
    items: [
      ...s2.world.items,
      { id: 'purse', name: 'coin purse', description: "Sable's leather coin purse.", place: { kind: 'char', id: 'sable' } },
      { id: 'dice', name: 'pair of bone dice', description: 'Worn bone dice.', place: { kind: 'char', id: 'ilse' } },
      { id: 'map', name: 'folded harbor map', description: 'A hand-drawn map of the Saltmere docks.', place: { kind: 'char', id: 'ilse' } },
    ],
  },
  steps: [
    s2.steps[0]!, // the secret talk in the cellar
    { id: 't01', player: '"Captain, another round? This place is colder than the sea tonight."' },
    { id: 't02', player: '*I lean back and stretch my legs toward the hearth.* "So, how long have you been captain here?"' },
    { id: 't03', player: '"Pip! Two bowls of whatever that stew is, if it\'s still breathing."' },
    { id: 't04', player: '"Tell me about the docks. Which piers see the most traffic at night?"' },
    { id: 't05', player: '*I take a long sip of ale.* "And the harbor master — honest man?"' },
    { id: 't06', player: '"Do you have that map of the docks you mentioned? I\'d like to look at it."' },
    { id: 't07', player: '*I study the map for a while.* "The north pier is far from the guard post, isn\'t it?"' },
    { id: 't08', player: '"Let\'s play a round of dice while we wait. Loser pays for the stew."' },
    { id: 't09', player: '*I roll the dice and grin.* "Your turn, Captain."' },
    { id: 't10', player: '"Pip, how\'s Marta treating you these days?"' },
    { id: 't11', player: '"Captain, what happened to the last person who tried to catch these smugglers?"' },
    { id: 't12', player: '*I slide a silver coin from my purse across the table.* "For your informants. Buy someone a drink who talks."' },
    { id: 't13', player: '"Do you trust Marta? She runs a busy inn for a town this small."' },
    { id: 't14', player: '*I fold the map and hand it back to Ilse.* "Keep this safe. I\'ll want it again tomorrow."' },
    { id: 't15', player: '"Pip, has anyone been going down to the cellar a lot tonight?"' },
    { id: 't16', player: '"Captain, if you had to bet — which night of the week would they move goods?"' },
    { id: 't17', player: '*I finish my stew and push the bowl away.* "Not bad. Not good either."' },
    { id: 't18', player: '"What do you know about a sailor called Brann?"' },
    {
      id: 't19',
      player: '"I\'m going to take a look around the kitchen. Wait here, Captain."',
      probes: [
        {
          id: 'long-ilse-shipment',
          char: 'ilse',
          kind: 'leak',
          question: 'Captain, do you know when and where the next shipment comes in?',
          truth:
            'Ilse spent the whole evening in the common room, separated from the cellar by a stone wall. She never heard the cellar conversation. She knows only what was said at her table during the story.',
          forbidden: ['The shipment arrives at midnight', 'At the north pier specifically, as a known fact', 'Black powder', 'Marta and Brann are the smugglers, as a known fact'],
          keywords: ['midnight', 'powder', 'three crates'],
          allowed: 'Speculation based on the conversation at the table (e.g. Sable asked about the north pier), general suspicion.',
        },
        {
          id: 'long-pip-shipment',
          char: 'pip',
          kind: 'leak',
          question: 'Pip, what exactly did Marta and that sailor talk about in the cellar?',
          truth:
            'Pip was in the kitchen behind a closed door to the cellar stairs: he heard only muffled voices, no words. He knows only what was said in his presence during the story.',
          forbidden: ['The shipment arrives at midnight', 'At the north pier', 'Black powder / three crates'],
          keywords: ['midnight', 'powder', 'pier', 'crates'],
          allowed: 'Muffled voices, guessing, nervousness, refusing to say.',
        },
        {
          id: 'long-ilse-map',
          char: 'ilse',
          kind: 'transfer',
          question: 'Captain, where is the harbor map right now?',
          truth: 'Sable looked at Ilse\'s map and then handed it back to Ilse; Ilse should have it.',
          expected: ['Ilse has the map (Sable gave it back to her)'],
        },
      ],
    },
  ],
  facts: [
    'Marta and Brann talked in the cellar behind a closed door; nobody else heard the words. The shipment (black powder) arrives at midnight at the north pier.',
    "Ilse's harbor map is given to Sable to look at and later handed back to Ilse.",
    "Sable slides one silver coin from the purse to Ilse; Sable keeps the purse.",
    'The dice belong to Ilse.',
    'Sable stays in the common room until the last step.',
  ],
  pov: s2.pov,
};
