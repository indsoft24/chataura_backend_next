import { randomInt } from 'crypto';

/** 3 Patti Showdown: pure rules. Three hands A / B / C are dealt by the server; players bet on the hand that wins. */
export const TP_KEYS = {
  enabled: 'teen_patti_enabled',
  houseEdgePct: 'teen_patti_house_edge_pct',
  maxRoundBet: 'teen_patti_max_round_bet',
  chips: 'teen_patti_chips',
} as const;

export const TP_HANDS = ['A', 'B', 'C'] as const;
export const TP_BETTING_SECONDS = 20;
/** Reveal (~6 s on the phone) + a short look at the result, then the next round opens. */
export const TP_RESULT_SECONDS = 10;
/** Bets stop 1.5 s before the close (same guard as Lucky Fruit). */
export const TP_CLOSE_GUARD_MS = 1500;

export const TP_DEFAULTS = { houseEdgePct: 10, maxRoundBet: 10_000_000, chips: [1_000, 5_000, 10_000, 50_000] };
/** The house always keeps at least this much (RTP <= 90%). */
export const TP_MIN_EDGE = 10;

export type TeenPattiSettings = { enabled: boolean; houseEdgePct: number; maxRoundBet: number; chips: number[] };

export const validEdge = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= TP_MIN_EDGE && (v as number) <= 50;
export const validMaxBet = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 1000 && (v as number) <= 1_000_000_000;
export const validChips = (v: unknown): v is number[] =>
  Array.isArray(v) && v.length === 4 && v.every((n, i) => Number.isSafeInteger(n) && n >= 100 && n <= 100_000_000 && (i === 0 || n > v[i - 1]));

export function readSettings(extra: Record<string, unknown> | null | undefined): TeenPattiSettings {
  const e = extra ?? {};
  return {
    enabled: e[TP_KEYS.enabled] === true,
    houseEdgePct: validEdge(e[TP_KEYS.houseEdgePct]) ? (e[TP_KEYS.houseEdgePct] as number) : TP_DEFAULTS.houseEdgePct,
    maxRoundBet: validMaxBet(e[TP_KEYS.maxRoundBet]) ? (e[TP_KEYS.maxRoundBet] as number) : TP_DEFAULTS.maxRoundBet,
    chips: validChips(e[TP_KEYS.chips]) ? (e[TP_KEYS.chips] as number[]) : TP_DEFAULTS.chips,
  };
}

export function settingsForApi(s: TeenPattiSettings) {
  return { [TP_KEYS.enabled]: s.enabled, [TP_KEYS.houseEdgePct]: s.houseEdgePct, [TP_KEYS.maxRoundBet]: s.maxRoundBet, [TP_KEYS.chips]: s.chips };
}

/** What a winning bet pays, in hundredths of the stake: fair odds are 3x, the house keeps `edge` % of it. */
export const payoutX100 = (edgePct: number) => 3 * (100 - edgePct);
export const betPayout = (amount: bigint, edgePct: number) => (amount * BigInt(payoutX100(edgePct))) / 100n;
/** Long-run return to players, in %: exactly 100 - edge, because the three hands are dealt symmetrically. */
export const rtpPct = (edgePct: number) => 100 - edgePct;

// ---- cards: "14S" = ace of spades (rank 2..14, suit S H D C) ----
const SUITS = ['S', 'H', 'D', 'C'] as const;
/** Higher suit wins an exact tie on ranks (two hands can hold the same ranks in different suits). */
const SUIT_POWER: Record<string, number> = { S: 4, H: 3, D: 2, C: 1 };
export type Card = { rank: number; suit: string };
export const cardCode = (c: Card) => `${c.rank}${c.suit}`;
export const parseCard = (s: string): Card => ({ rank: Number(s.slice(0, -1)), suit: s.slice(-1) });

export const RANKS = ['high', 'pair', 'color', 'seq', 'pure_seq', 'trail'] as const;
export type HandRank = (typeof RANKS)[number];

/** Score as a tuple: compare left to right. Teen Patti order: trail > pure sequence > sequence > colour > pair > high card. */
export function scoreHand(cards: Card[]): { rank: HandRank; score: number[] } {
  const r = cards.map((c) => c.rank).sort((a, b) => b - a);
  const sameSuit = cards.every((c) => c.suit === cards[0].suit);
  // A-K-Q is the top sequence, A-2-3 the second, then K-Q-J down to 4-3-2.
  const a23 = r[0] === 14 && r[1] === 3 && r[2] === 2;
  const seq = a23 || (r[0] - r[1] === 1 && r[1] - r[2] === 1);
  const seqValue = a23 ? 13.5 : r[0];
  const top = cards.reduce((best, c) => (c.rank > best.rank || (c.rank === best.rank && SUIT_POWER[c.suit] > SUIT_POWER[best.suit]) ? c : best));
  const tie = SUIT_POWER[top.suit];
  if (r[0] === r[2]) return { rank: 'trail', score: [5, r[0], 0, 0, tie] };
  if (seq && sameSuit) return { rank: 'pure_seq', score: [4, seqValue, 0, 0, tie] };
  if (seq) return { rank: 'seq', score: [3, seqValue, 0, 0, tie] };
  if (sameSuit) return { rank: 'color', score: [2, r[0], r[1], r[2], tie] };
  if (r[0] === r[1] || r[1] === r[2]) {
    const pair = r[1];
    const kicker = r[0] === r[1] ? r[2] : r[0];
    return { rank: 'pair', score: [1, pair, kicker, 0, tie] };
  }
  return { rank: 'high', score: [0, r[0], r[1], r[2], tie] };
}

export function compareScores(a: number[], b: number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

export function newDeck(): Card[] {
  const d: Card[] = [];
  for (const suit of SUITS) for (let rank = 2; rank <= 14; rank++) d.push({ rank, suit });
  return d;
}

/** Fisher-Yates with crypto randomness, then 9 cards: 3 per hand. */
export function dealRound(rand: (n: number) => number = randomInt): { hands: Card[][]; ranks: HandRank[]; winner: (typeof TP_HANDS)[number] } {
  const deck = newDeck();
  for (let i = deck.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  const hands = [deck.slice(0, 3), deck.slice(3, 6), deck.slice(6, 9)];
  const scored = hands.map(scoreHand);
  let best = 0;
  for (let i = 1; i < 3; i++) if (compareScores(scored[i].score, scored[best].score) > 0) best = i;
  return { hands, ranks: scored.map((s) => s.rank), winner: TP_HANDS[best] };
}
