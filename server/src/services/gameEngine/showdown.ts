import { HandEvaluator } from './HandEvaluator';
import { formatCard } from './formatCard';
import { Card, Player, PotResult, WinnerInfo } from '../../../../shared/types/game.types';

interface SidePot {
  amount: number;
  eligiblePlayers: Player[];
  // The part of a bet nobody else could match: it simply goes back to the player who made it
  isRefund?: boolean;
}

export interface ShowdownResult {
  winners: WinnerInfo[];
  pots: PotResult[];
  refunds: Array<{ playerId: string; playerName: string; amount: number }>;
}

const samePlayers = (a: Player[], b: Player[]): boolean =>
  a.length === b.length && a.every(player => b.includes(player));

/**
 * Splits everything the players put in this hand into a main pot and side pots,
 * based on each player's total contribution. Chips from folded players stay in
 * the pots but they can't win them. Layers contested by the same players are one pot.
 */
export function buildPots(
  players: Player[],
  contributions: Map<string, number>,
  fallbackEligible: Player[]
): SidePot[] {
  const contributionOf = (player: Player) => contributions.get(player.id) || 0;
  const levels = Array.from(new Set(players.map(contributionOf).filter(amount => amount > 0)))
    .sort((a, b) => a - b);

  const pots: SidePot[] = [];
  let previousLevel = 0;

  for (const level of levels) {
    const contributors = players.filter(player => contributionOf(player) >= level);
    const eligiblePlayers = contributors.filter(player => !player.isFolded);
    const amount = (level - previousLevel) * contributors.length;
    const lastPot = pots[pots.length - 1];

    if (contributors.length === 1 && eligiblePlayers.length === 1) {
      pots.push({ amount, eligiblePlayers, isRefund: true });
    } else if (eligiblePlayers.length === 0) {
      if (lastPot) {
        lastPot.amount += amount;
      } else {
        pots.push({ amount, eligiblePlayers: fallbackEligible });
      }
    } else if (lastPot && !lastPot.isRefund && samePlayers(lastPot.eligiblePlayers, eligiblePlayers)) {
      lastPot.amount += amount;
    } else {
      pots.push({ amount, eligiblePlayers });
    }
    previousLevel = level;
  }

  return pots;
}

const potLabel = (index: number, total: number): string => {
  if (total === 1) return 'Pot';
  if (index === 0) return 'Main pot';
  return total === 2 ? 'Side pot' : `Side pot ${index}`;
};

/**
 * Awards every pot to its best eligible hand(s), splitting ties (odd chips go to the
 * first winners). Mutates player chips. Returns one entry per winning player, plus the
 * result of each pot (main pot first) and any uncalled bets that were handed back.
 */
export function settleShowdown(
  players: Player[],
  communityCards: Card[],
  contributions: Map<string, number>,
  evaluator: HandEvaluator
): ShowdownResult {
  const activePlayers = players.filter(p => !p.isFolded);
  const hands = activePlayers.map(player => ({
    player,
    hand: evaluator.evaluateHand([...player.cards, ...communityCards])
  }));

  const handByPlayerId = new Map(hands.map(entry => [entry.player.id, entry.hand]));
  const winnings = new Map<string, number>();
  const refunds: ShowdownResult['refunds'] = [];
  const contested: Array<Omit<PotResult, 'label'>> = [];

  for (const pot of buildPots(players, contributions, activePlayers)) {
    if (pot.isRefund) {
      const player = pot.eligiblePlayers[0];
      player.chips += pot.amount;
      refunds.push({ playerId: player.id, playerName: player.name, amount: pot.amount });
      continue;
    }

    const eligibleHands = hands.filter(({ player }) => pot.eligiblePlayers.includes(player));
    const bestHand = eligibleHands.reduce((best, entry) =>
      evaluator.compareHands(entry.hand, best) > 0 ? entry.hand : best,
    eligibleHands[0].hand);
    const winners = eligibleHands.filter(({ hand }) => evaluator.compareHands(hand, bestHand) === 0);
    const share = Math.floor(pot.amount / winners.length);
    const remainder = pot.amount % winners.length;

    contested.push({
      amount: pot.amount,
      handDescription: bestHand.descr,
      winners: winners.map(({ player }, index) => {
        const amount = share + (index < remainder ? 1 : 0);
        player.chips += amount;
        winnings.set(player.id, (winnings.get(player.id) || 0) + amount);
        return { playerId: player.id, playerName: player.name, amount };
      })
    });
  }

  return {
    winners: Array.from(winnings, ([playerId, amount]) => {
      const hand = handByPlayerId.get(playerId);
      return {
        playerId,
        playerName: players.find(candidate => candidate.id === playerId)!.name,
        amount,
        handDescription: hand?.descr || 'Hand',
        winningCards: (hand?.cards || []).map(formatCard)
      };
    }),
    pots: contested.map((pot, index) => ({ label: potLabel(index, contested.length), ...pot })),
    refunds
  };
}
