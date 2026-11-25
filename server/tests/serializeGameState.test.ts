import { describe, it, expect } from 'vitest';
import { serializeGameState } from '../src/services/socket/serializeGameState';

const player = (id: string, isFolded = false) => ({
  id,
  isFolded,
  cards: [
    { rank: 'A', suit: 'spades', value: 14 },
    { rank: '10', suit: 'hearts', value: 10 }
  ]
});

const cardsSeenBy = (gameState: any, viewerId?: string) =>
  Object.fromEntries(serializeGameState(gameState, viewerId).players.map((p: any) => [p.id, p.cards]));

describe('hole card visibility', () => {
  it('shows a player only their own cards during a hand', () => {
    const gameState = { stage: 'river', players: [player('A'), player('B')] };
    expect(cardsSeenBy(gameState, 'A')).toEqual({ A: ['A♠', '10♥'], B: [] });
    expect(cardsSeenBy(gameState)).toEqual({ A: [], B: [] });
  });

  it('turns over every live hand at a contested showdown, but not folded ones', () => {
    const gameState = { stage: 'showdown', players: [player('A'), player('B'), player('C', true)] };
    expect(cardsSeenBy(gameState, 'A')).toEqual({ A: ['A♠', '10♥'], B: ['A♠', '10♥'], C: [] });
    // Spectators see the showdown too
    expect(cardsSeenBy(gameState)).toEqual({ A: ['A♠', '10♥'], B: ['A♠', '10♥'], C: [] });
    // A folded player still sees their own cards
    expect(cardsSeenBy(gameState, 'C').C).toEqual(['A♠', '10♥']);
  });

  it('keeps the winner\'s cards hidden when everyone else folded', () => {
    const gameState = { stage: 'showdown', players: [player('A'), player('B', true)] };
    expect(cardsSeenBy(gameState, 'B')).toEqual({ A: [], B: ['A♠', '10♥'] });
    expect(cardsSeenBy(gameState)).toEqual({ A: [], B: [] });
  });
});
