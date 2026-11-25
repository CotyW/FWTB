import { describe, it, expect } from 'vitest';
import { GameEngine } from '../src/services/gameEngine/GameEngine';

const createEngine = (names: string[], chips: number[] = [], blinds = { smallBlind: 10, bigBlind: 20 }) => {
  const engine = new GameEngine(
    'room',
    names.map((name, position) => ({
      id: name,
      name,
      chips: chips[position] ?? 1000,
      cards: [],
      position,
      isFolded: false,
      isAllIn: false,
      currentBet: 0
    })) as any,
    { startingChips: 1000, ...blinds, levelMinutes: 10, maxPlayers: 6 } as any
  );
  const internals = engine as any;
  chips.forEach((amount, i) => (internals.gameState.players[i].chips = amount));
  engine.now = () => 0;
  return engine;
};

const state = (engine: GameEngine) => engine.getGameState();
const current = (engine: GameEngine) => state(engine).players[state(engine).currentPlayerIndex];
const act = (engine: GameEngine, type: string, amount?: number) =>
  engine.handlePlayerAction(current(engine).id, { type, amount } as any);
const totalChips = (engine: GameEngine) => state(engine).players.reduce((sum, p) => sum + p.chips, 0);

describe('running out the board when nobody can bet', () => {
  it('does not make the last player with chips check every street against all-in opponents', () => {
    // A (dealer/small blind) covers B; B shoves and A calls
    const engine = createEngine(['A', 'B'], [1000, 300]);
    engine.startHand();
    act(engine, 'call');
    act(engine, 'all-in');
    act(engine, 'call');

    expect(state(engine).stage).toBe('showdown');
    expect(state(engine).communityCards).toHaveLength(5);
    expect(totalChips(engine)).toBe(1300);
  });

  it('still lets the last player with chips call or fold a bet they have not matched', () => {
    const engine = createEngine(['A', 'B', 'C'], [1000, 100, 100]);
    engine.startHand();
    act(engine, 'call'); // A
    act(engine, 'all-in'); // B
    act(engine, 'all-in'); // C

    expect(state(engine).stage).toBe('preflop');
    expect(current(engine).id).toBe('A');
    act(engine, 'call');
    expect(state(engine).stage).toBe('showdown');
    expect(totalChips(engine)).toBe(1200);
  });

  it('deals straight through when the blinds put a heads-up player all in', () => {
    // A (dealer) is all in for the small blind, so B has nobody to bet against
    const engine = createEngine(['A', 'B'], [10, 1000]);
    engine.startHand();

    expect(state(engine).stage).toBe('showdown');
    expect(totalChips(engine)).toBe(1010);
  });

  it('lets the small blind call or fold when the big blind is all in for more', () => {
    const engine = createEngine(['A', 'B'], [1000, 20]);
    engine.startHand();

    expect(state(engine).stage).toBe('preflop');
    expect(current(engine).id).toBe('A');
    act(engine, 'call');
    expect(state(engine).stage).toBe('showdown');
    expect(totalChips(engine)).toBe(1020);
  });
});

describe('short big blind', () => {
  it('still costs the full big blind to call', () => {
    // C is the big blind with only 30 chips at 50/100
    const engine = createEngine(['A', 'B', 'C'], [1000, 1000, 30], { smallBlind: 50, bigBlind: 100 });
    engine.startHand();

    expect(state(engine).currentBet).toBe(100);
    expect(state(engine).minRaiseTo).toBe(200);
    act(engine, 'call'); // A puts in 100
    expect(state(engine).players[0].chips).toBe(900);
    act(engine, 'call'); // B completes from 50 to 100
    expect(state(engine).players[1].chips).toBe(900);
    expect(state(engine).pot).toBe(230);
    expect(state(engine).stage).toBe('flop');
  });

  it('heads-up: the small blind is not asked to call more than the short big blind posted', () => {
    const engine = createEngine(['A', 'B'], [1000, 30], { smallBlind: 50, bigBlind: 100 });
    engine.startHand();

    expect(state(engine).stage).toBe('showdown');
    // A gets back the 20 that B could not cover
    expect(totalChips(engine)).toBe(1030);
    expect(state(engine).players[0].chips).toBeGreaterThanOrEqual(970);
  });
});

describe('invalid raise amounts', () => {
  it.each([undefined, NaN, 60.5, '80', Infinity])('rejects %s without touching any chips', (amount) => {
    const engine = createEngine(['A', 'B', 'C']);
    engine.startHand();
    expect(() => act(engine, 'raise', amount as any)).toThrow();
    expect(totalChips(engine) + state(engine).pot).toBe(3000);
    expect(current(engine).id).toBe('A');
  });
});

describe('leaving while the game is paused', () => {
  it('folds the leaver even on their own turn', () => {
    const engine = createEngine(['A', 'B', 'C']);
    engine.startHand();
    engine.pause();

    expect(() => engine.forfeitPlayer('A')).not.toThrow();
    expect(state(engine).players[0].isFolded).toBe(true);
    expect(current(engine).id).toBe('B');
    expect(engine.isPaused()).toBe(true);
  });
});
