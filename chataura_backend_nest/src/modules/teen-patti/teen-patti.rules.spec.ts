import { TP_DEFAULTS, betPayout, compareScores, dealRound, newDeck, parseCard, payoutX100, readSettings, rtpPct, scoreHand, validChips, validEdge } from './teen-patti.rules';

const hand = (...codes: string[]) => scoreHand(codes.map(parseCard));
const beats = (a: string[], b: string[]) => compareScores(hand(...a).score, hand(...b).score) > 0;

describe('3 Patti rules', () => {
  it('ranks: trail > pure sequence > sequence > colour > pair > high card', () => {
    const trail = ['5S', '5H', '5D'];
    const pure = ['10H', '11H', '12H'];
    const seq = ['10H', '11S', '12D'];
    const colour = ['2H', '9H', '13H'];
    const pair = ['9H', '9S', '3D'];
    const high = ['14H', '9S', '3D'];
    expect([trail, pure, seq, colour, pair, high].map((h) => hand(...h).rank)).toEqual(['trail', 'pure_seq', 'seq', 'color', 'pair', 'high']);
    const order = [trail, pure, seq, colour, pair, high];
    for (let i = 0; i < order.length - 1; i++) expect(beats(order[i], order[i + 1])).toBe(true);
  });

  it('sequences: A-K-Q beats A-2-3 beats K-Q-J; 2-3-4 is lowest', () => {
    expect(beats(['14H', '13S', '12D'], ['14S', '2H', '3D'])).toBe(true);
    expect(beats(['14S', '2H', '3D'], ['13H', '12S', '11D'])).toBe(true);
    expect(beats(['4H', '3S', '2D'], ['14D', '9S', '3D'])).toBe(true); // even the lowest sequence beats a high card
    expect(hand('4H', '3S', '2D').rank).toBe('seq');
    expect(hand('14S', '13S', '2S').rank).toBe('color'); // A-K-2 is not a sequence
  });

  it('pair compares pair rank, then kicker; higher trail wins', () => {
    expect(beats(['9H', '9S', '3D'], ['8H', '8S', '14D'])).toBe(true);
    expect(beats(['9H', '9S', '5D'], ['9D', '9C', '4D'])).toBe(true);
    expect(beats(['6H', '6S', '6D'], ['5H', '5S', '5D'])).toBe(true);
  });

  it('exact rank tie is broken by the suit of the top card (S > H > D > C)', () => {
    expect(beats(['14S', '9H', '3D'], ['14H', '9S', '3C'])).toBe(true);
    expect(beats(['14D', '9H', '3D'], ['14C', '9S', '3C'])).toBe(true);
  });

  it('a deal uses 9 different cards, one winner, and the winner really is the best hand', () => {
    for (let i = 0; i < 300; i++) {
      const d = dealRound();
      const codes = d.hands.flat().map((c) => `${c.rank}${c.suit}`);
      expect(new Set(codes).size).toBe(9);
      const scores = d.hands.map((h) => scoreHand(h).score);
      const w = 'ABC'.indexOf(d.winner);
      for (let j = 0; j < 3; j++) if (j !== w) expect(compareScores(scores[w], scores[j])).toBeGreaterThan(0);
    }
  });

  it('house edge: RTP is exactly 100 - edge, and a long simulation lands near it (each hand wins 1/3)', () => {
    const edge = 10;
    expect(rtpPct(edge)).toBe(90);
    expect(payoutX100(edge)).toBe(270);
    expect(betPayout(1000n, edge)).toBe(2700n);
    let wins = [0, 0, 0];
    const n = 30_000;
    for (let i = 0; i < n; i++) wins['ABC'.indexOf(dealRound().winner)]++;
    for (const w of wins) expect(Math.abs(w / n - 1 / 3)).toBeLessThan(0.02);
    const paid = (wins[0] * Number(betPayout(1000n, edge))) / (n * 1000);
    expect(paid).toBeGreaterThan(0.86);
    expect(paid).toBeLessThan(0.94);
  });

  it('a full deck has 52 cards; settings never allow an edge under 10 %', () => {
    expect(newDeck()).toHaveLength(52);
    expect(validEdge(9)).toBe(false);
    expect(validEdge(10)).toBe(true);
    expect(readSettings({ teen_patti_house_edge_pct: 5 }).houseEdgePct).toBe(10);
    expect(readSettings({}).enabled).toBe(false);
    expect(readSettings({}).chips).toEqual(TP_DEFAULTS.chips);
    expect(validChips([100, 200, 300, 300])).toBe(false);
  });
});
