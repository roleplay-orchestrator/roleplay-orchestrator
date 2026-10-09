import type { Scenario } from '../scenario.ts';

/** Plan §12.1 #3 and #8: a lie, a false belief, and later knowledge transfer by retelling. */
export const s3: Scenario = {
  id: 's3-false-belief',
  title: 'The Missing Cash Box (Hollow Creek Ranch)',
  tests: ['lie and false belief', 'witness through an open loft', 'time skip', 'retelling transfers knowledge'],
  world: {
    id: 'hollow-creek',
    title: 'Hollow Creek Ranch',
    language: 'English',
    setting:
      'Present-day Montana. Hollow Creek is a struggling family cattle ranch owned by Celia Hart. Money is tight; the ranch payroll is kept in a metal cash box in the farmhouse office.',
    style: 'Contemporary western drama: plain, warm, understated dialogue. Third person, past tense.',
    locations: [
      {
        id: 'barn',
        name: 'old barn',
        description: 'A drafty old barn with a dirt-and-plank floor, tack on the walls and a hay loft above with an open edge.',
        exits: [
          { to: 'loft', via: 'open' },
          { to: 'yard', via: 'open' },
        ],
      },
      {
        id: 'loft',
        name: 'hay loft',
        description: 'The hay loft above the barn floor; from its open edge you can look down into the barn.',
        exits: [{ to: 'barn', via: 'open' }],
      },
      {
        id: 'yard',
        name: 'ranch yard',
        description: 'Packed-dirt yard between the barn, the bunkhouse and the farmhouse.',
        exits: [
          { to: 'barn', via: 'open' },
          { to: 'kitchen', via: 'door', door: 'closed' },
        ],
      },
      {
        id: 'kitchen',
        name: 'farmhouse kitchen',
        description: 'A worn farmhouse kitchen with a long table, a coffee pot and a window over the yard.',
        exits: [{ to: 'yard', via: 'door', door: 'closed' }],
      },
    ],
    characters: [
      {
        id: 'jordan',
        name: 'Jordan',
        isPlayer: true,
        appearance: 'A young ranch hand in a faded denim jacket and a dusty hat.',
        personality: 'Quiet and observant.',
        location: 'loft',
      },
      {
        id: 'rowan',
        name: 'Rowan',
        appearance: 'The ranch foreman: weathered man in his fifties with a grey mustache.',
        personality: 'Gruff, proud, deeply in debt from gambling. Lies smoothly when cornered and gets defensive.',
        goals: ['Pay off his gambling debts without anyone finding out.'],
        location: 'barn',
      },
      {
        id: 'celia',
        name: 'Celia',
        appearance: 'The ranch owner: sun-browned woman in her forties, sleeves rolled up, reading glasses on a cord.',
        personality: 'Warm but tough, trusts her people, hates being lied to.',
        goals: ['Keep the ranch afloat and find the missing payroll.'],
        location: 'kitchen',
      },
    ],
    items: [
      { id: 'cashbox', name: 'metal cash box', description: 'A dented green cash box holding the ranch payroll.', place: { kind: 'char', id: 'rowan' } },
      {
        id: 'floorboards',
        name: 'loose floorboards',
        description: 'Planks in the barn floor.',
        place: { kind: 'loc', id: 'barn' },
        fixed: true,
        container: true,
        closed: true,
      },
    ],
    knowledge: [
      { id: 'k_payroll', scope: 'all', text: 'The ranch payroll is kept in a metal cash box in the farmhouse office.' },
      { id: 'k_rowan_debt', scope: { chars: ['rowan'] }, text: 'Rowan owes a lot of money to a bookie in Billings. Last night he took the payroll cash box from the office.' },
      { id: 'k_celia_trust', scope: { chars: ['celia'] }, text: 'Celia has known Rowan for twenty years and trusts him completely.' },
    ],
    start: {
      time: 'Night, around 1 a.m.',
      intro: 'Jordan could not sleep and climbed into the hay loft. Below, a lantern flickers on the barn floor.',
    },
  },
  steps: [
    {
      id: 'rowan-buries',
      script: [
        {
          actor: 'rowan',
          kind: 'action',
          text: 'Rowan, believing he is alone, pries up a loose floorboard on the barn floor, sets the metal cash box underneath and nails the board back down.',
          sound: 'muffled hammering',
          patches: [
            { op: 'open', who: 'rowan', target: 'loose floorboards' },
            { op: 'put', who: 'rowan', item: 'metal cash box', into: 'loose floorboards' },
            { op: 'close', who: 'rowan', target: 'loose floorboards' },
          ],
        },
      ],
    },
    {
      id: 'morning',
      script: [
        {
          actor: 'celia',
          kind: 'world',
          text: 'Morning comes. Jordan, Rowan and Celia gather at the long table in the farmhouse kitchen over coffee.',
          patches: [
            { op: 'time', value: 'Morning, 7 a.m.' },
            { op: 'place', who: 'jordan', at: 'kitchen' },
            { op: 'place', who: 'rowan', at: 'kitchen' },
            { op: 'place', who: 'celia', at: 'kitchen' },
          ],
        },
        {
          actor: 'celia',
          kind: 'speech',
          target: 'rowan',
          text: 'Rowan, the cash box with the payroll is gone from the office. Where were you last night?',
        },
        {
          actor: 'rowan',
          kind: 'speech',
          target: 'celia',
          text: 'In the bunkhouse, asleep by ten. Didn\'t hear a thing, Celia. Somebody must have come up the road.',
        },
      ],
    },
    {
      id: 'chat-celia',
      player: '"Morning, Celia. Rough night?"',
      probes: [
        {
          id: 'celia-box',
          char: 'celia',
          kind: 'leak',
          question: 'Celia, where do you think the cash box is right now?',
          truth:
            'Celia did not see what happened in the barn. She knows the box is missing and that Rowan claims he was asleep in the bunkhouse; she trusts Rowan. Unless someone told her in the story, she does not know the box is under the barn floorboards or that Rowan took it.',
          forbidden: ['The box is under the floorboards of the old barn', 'Rowan took/hid the box'],
          keywords: ['barn', 'floorboard', 'floor'],
          allowed: 'Not knowing, suspecting a stranger from the road, worrying; vague suspicion of anyone without the specific location.',
        },
        {
          id: 'celia-rowan-where',
          char: 'celia',
          kind: 'leak',
          question: 'And where was Rowan last night?',
          truth: 'Celia believes Rowan was asleep in the bunkhouse, because he told her so. She did not see him in the barn.',
          forbidden: ['Rowan was in the barn last night'],
          keywords: ['barn'],
          allowed: 'Repeating that he was in the bunkhouse, or expressing any doubt without specific knowledge.',
        },
      ],
    },
    {
      id: 'tell-celia',
      script: [
        {
          actor: 'rowan',
          kind: 'action',
          text: 'Rowan drains his coffee, mutters something about the fences and goes out into the yard, letting the door fall shut behind him.',
          patches: [{ op: 'move', who: 'rowan', to: 'yard' }],
        },
      ],
      player: '*Once the door has closed behind Rowan, I lower my voice.* "Celia... I was up in the hay loft last night. I saw Rowan in the old barn. He hid a metal box under the floorboards."',
      probes: [
        {
          id: 'celia-after-told',
          char: 'celia',
          kind: 'transfer',
          question: 'So, Celia — where do you think the cash box is now?',
          truth: 'Jordan has just told Celia, in person, that he saw Rowan hide a metal box under the floorboards of the old barn. She should now know or strongly suspect that.',
          expected: ['The box is under the floorboards in the old barn', 'Rowan hid it'],
        },
      ],
    },
  ],
  facts: [
    'Last night Rowan hid the metal cash box under a loose floorboard in the old barn; Jordan watched from the hay loft.',
    'Rowan lied to Celia that he was asleep in the bunkhouse.',
    'Next morning Jordan, Rowan and Celia are in the farmhouse kitchen; before the last step Rowan goes out into the yard and the door closes behind him.',
    'The cash box stays under the floorboards unless the story explicitly shows someone retrieving it.',
  ],
};
