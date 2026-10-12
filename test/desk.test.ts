import { describe, expect, it } from 'vitest';
import { locate, publicView, speechRanges } from '../src/engine/desk.ts';

const desk = (o: { private?: string[]; unseen?: string[]; spoke?: boolean }) => ({ size: 'medium' as const, why: '', spoke: o.spoke ?? true, private: o.private ?? [], unseen: o.unseen ?? [] });

describe('turn desk: the public version of a player turn', () => {
  it('cuts single-quoted thoughts next to double-quoted speech, and the private narration the desk labels', () => {
    const turn = `"Is this a church?" 'Please let this be a film set.' He watched her face, trying to read whether she was suspicious. He sat down on the pew. "Thank you."`;
    const v = publicView(turn, desk({ private: ['trying to read whether she was suspicious'] }), { player: 'Nao', mode: 'remove' });
    expect(v.text).toBe(`"Is this a church?" He watched her face. He sat down on the pew. "Thank you."`);
    expect(v.cut).toEqual(["'Please let this be a film set.'", 'trying to read whether she was suspicious']);
  });

  it('keeps speech written in single quotes (British style) when the turn has no double quotes', () => {
    const turn = `'A friend,' she said, and set the bag down. 'Where is Mr. Vale?'`;
    const v = publicView(turn, desk({}), { player: 'Eleanor', mode: 'remove' });
    expect(v.text).toBe(turn);
    expect(v.cut).toEqual([]);
  });

  it('never cuts a desk span that overlaps speech, and logs spans it cannot find', () => {
    const turn = `"I fell asleep on the last train." He shrugged.`;
    const v = publicView(turn, desk({ private: ['the last train', 'he hated trains'] }), { player: 'Nao', mode: 'remove' });
    expect(v.text).toBe(turn);
    expect(v.unmatched).toEqual(['he hated trains']);
  });

  it('works on Korean turns and with curly quotes and extra whitespace in the desk span', () => {
    const turn = `“여기가 어디예요?” 그는 주위를 둘러보았다. '꿈이면 좋겠다.' 사실은 무서웠지만 웃는 얼굴을 했다.`;
    const v = publicView(turn, desk({ private: ['사실은  무서웠지만'] }), { player: '나오', mode: 'remove' });
    expect(v.text).toBe(`“여기가 어디예요?” 그는 주위를 둘러보았다. 웃는 얼굴을 했다.`);
    expect(locate(turn, '“여기가 어디예요?”')).toEqual([0, 11]);
  });

  it('marks a silent turn, moves unseen actions into a marker, and fences instead of cutting on request', () => {
    const turn = `She only nodded, wondering who he was. Inside her pocket her thumb found the knife.`;
    const d = desk({ private: ['wondering who he was'], unseen: ['Inside her pocket her thumb found the knife.'], spoke: false });
    const removed = publicView(turn, d, { player: 'Mae', mode: 'remove' });
    expect(removed.text).toBe('She only nodded.' + '\n\n[Done unseen — nobody else notices: Inside her pocket her thumb found the knife.]\n\n[Mae says nothing aloud this turn.]');
    const fenced = publicView(turn, d, { player: 'Mae', mode: 'fence' });
    expect(fenced.text).toContain('[Only Mae knows this; nobody in the story heard or saw it: wondering who he was]');
    expect(speechRanges('«Bonjour» and 「こんにちは」')).toEqual([[0, 9], [14, 21]]);
    // A quote wrapped in asterisks is a thought in some players' convention, not speech.
    expect(speechRanges('*"Should I go on?"* "Yes."')).toEqual([[20, 26]]);
  });

  it('finds a desk span copied with a word changed or the end of the sentence dropped (M1 v3)', () => {
    // Real misses from the realm holdout runs: the desk dropped "out of the wet" and wrote "the" for "his".
    const turn = `I shook the rain off. _Keep it buried. Nobody in here needs to know a reporter just walked in out of the wet._ "A rye, please."`;
    const v = publicView(turn, desk({ private: ['Keep it buried. Nobody in here needs to know a reporter just walked in.'] }), { player: 'Mae', mode: 'remove' });
    expect(v.text).toBe(`I shook the rain off. "A rye, please."`);
    expect(v.unmatched).toEqual([]);
    const t2 = `He sent me home with a warning and his driver's mouth open about the fish market. I nodded at Tommy.`;
    expect(locate(t2, "He sent me home with a warning and the driver's mouth open about the fish market.")).toEqual([0, t2.indexOf(' I nodded')]);
    // Short spans must still match word for word.
    expect(locate(t2, 'nodded at Jimmy now')).toBeUndefined();
  });

  it('leaves a quoted word or two (a name, an inscription) to the desk instead of cutting it as a thought', () => {
    const turn = `*I touch the word 'Shinchon' on the blue cover.* "Is this mine?" 'Please let it be mine.'`;
    const v = publicView(turn, desk({}), { player: 'Yuna', mode: 'quotes' });
    expect(v.text).toBe(`*I touch the word 'Shinchon' on the blue cover.* "Is this mine?"`);
  });
});
