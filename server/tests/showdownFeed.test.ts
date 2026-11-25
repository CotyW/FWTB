import { describe, it, expect } from 'vitest';
import { GameEngine } from '../src/services/gameEngine/GameEngine';

const SUITS: Record<string, string> = { h: 'hearts', d: 'diamonds', c: 'clubs', s: 'spades' };
const VALUES: Record<string, number> = {
  '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, '10': 10, J: 11, Q: 12, K: 13, A: 14
};
const card = (code: string) => {
  const rank = code.slice(0, -1);
  return { rank, suit: SUITS[code.slice(-1)], value: VALUES[rank] };
};

const createEngine = (names: string[], chips: number[] = [], options: { pacedRunout?: boolean } = {}) => {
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
    { startingChips: 1000, smallBlind: 10, bigBlind: 20, levelMinutes: 10, maxPlayers: 6 } as any,
    options
  );
  chips.forEach((amount, i) => ((engine as any).gameState.players[i].chips = amount));
  engine.now = () => 0;
  return engine;
};

// Deal order: each player's two hole cards in seat order, then flop (3), turn, river
const stackDeck = (engine: GameEngine, codes: string[]) => {
  const queue = codes.map(card);
  (engine as any).deck = { shuffle: () => undefined, drawCard: () => queue.shift() };
};

const state = (engine: GameEngine) => engine.getGameState();
const current = (engine: GameEngine) => state(engine).players[state(engine).currentPlayerIndex];
const act = (engine: GameEngine, type: string, amount?: number) =>
  engine.handlePlayerAction(current(engine).id, { type, amount } as any);
const logText = (engine: GameEngine) => state(engine).log.map(entry => entry.text);

const BOARD = ['3c', '7d', '9h', 'Js', '5c'];

describe('action log', () => {
  it('records blinds, actions, streets and the result in order', () => {
    const engine = createEngine(['A', 'B', 'C']);
    stackDeck(engine, ['Ah', 'Ad', 'Kh', 'Kd', '2h', '2d', ...BOARD]);
    engine.startHand();
    act(engine, 'raise', 60); // A
    act(engine, 'call'); // B
    act(engine, 'fold'); // C
    act(engine, 'check'); // B
    act(engine, 'raise', 100); // A bets the flop
    act(engine, 'fold'); // B

    expect(logText(engine)).toEqual([
      'Hand 1 · Blinds 10/20',
      'B posted the small blind 10',
      'C posted the big blind 20',
      'A raised to 60',
      'B called 50',
      'C folded',
      'Flop: 3♣ 7♦ 9♥',
      'B checked',
      'A bet 100',
      'B folded',
      'A won 240'
    ]);
  });

  it('never mentions hole cards when the pot is won by a fold', () => {
    const engine = createEngine(['A', 'B']);
    engine.startHand();
    act(engine, 'fold');
    expect(logText(engine).some(text => text.includes('shows'))).toBe(false);
  });

  it('keeps earlier hands in the feed and gives every entry a unique id', () => {
    const engine = createEngine(['A', 'B']);
    engine.startHand();
    act(engine, 'fold');
    engine.nextHand();
    const log = state(engine).log;
    expect(log.filter(entry => entry.kind === 'hand').map(entry => entry.text))
      .toEqual(['Hand 1 · Blinds 10/20', 'Hand 2 · Blinds 10/20']);
    expect(new Set(log.map(entry => entry.id)).size).toBe(log.length);
  });
});

describe('paced all-in runout', () => {
  const allInPreflop = () => {
    const engine = createEngine(['A', 'B'], [], { pacedRunout: true });
    stackDeck(engine, ['Ah', 'Ad', 'Kh', 'Kd', ...BOARD]);
    engine.startHand();
    act(engine, 'all-in');
    act(engine, 'call');
    return engine;
  };

  it('turns the hands up first, then deals one street per step', () => {
    const engine = allInPreflop();
    expect(state(engine)).toMatchObject({ runout: true, stage: 'preflop', communityCards: [] });
    expect(state(engine).winners).toBeUndefined();
    expect(logText(engine).slice(-2)).toEqual(['A shows A♥ A♦', 'B shows K♥ K♦']);

    engine.stepRunout();
    expect(state(engine)).toMatchObject({ runout: true, stage: 'flop' });
    expect(state(engine).communityCards).toHaveLength(3);
    engine.stepRunout();
    expect(state(engine).communityCards).toHaveLength(4);
    engine.stepRunout();
    expect(state(engine)).toMatchObject({ runout: true, stage: 'river' });
    expect(state(engine).communityCards).toHaveLength(5);
    expect(state(engine).winners).toBeUndefined();

    engine.stepRunout();
    expect(state(engine)).toMatchObject({ runout: false, stage: 'showdown' });
    expect(state(engine).winners?.[0]).toMatchObject({ playerId: 'A', amount: 2000 });
    expect(logText(engine).slice(-1)).toEqual(['A won 2000 with Pair, A\'s']);
  });

  it('accepts no more betting once the runout has started', () => {
    const engine = allInPreflop();
    expect(() => engine.handlePlayerAction('A', { type: 'check' })).toThrow('Betting is over');
  });

  it('ends the hand if the only player with chips behind leaves mid-runout', () => {
    const engine = createEngine(['A', 'B'], [1000, 300], { pacedRunout: true });
    engine.startHand();
    act(engine, 'call');
    act(engine, 'all-in');
    act(engine, 'call');
    expect(state(engine).runout).toBe(true);

    engine.forfeitPlayer('A');
    expect(state(engine)).toMatchObject({ runout: false, stage: 'showdown' });
    expect(state(engine).winners?.[0]).toMatchObject({ playerId: 'B', handDescription: 'Won by fold' });
  });

  it('starts a runout straight from the blinds when nobody can bet', () => {
    const engine = createEngine(['A', 'B'], [10, 1000], { pacedRunout: true });
    engine.startHand();
    expect(state(engine)).toMatchObject({ runout: true, stage: 'preflop' });
  });

  it('does not pace a normal hand', () => {
    const engine = createEngine(['A', 'B'], [], { pacedRunout: true });
    engine.startHand();
    act(engine, 'call');
    act(engine, 'check');
    expect(state(engine)).toMatchObject({ runout: false, stage: 'flop' });
  });
});

describe('pot results and winning cards', () => {
  it('labels main and side pots and leaves the uncalled bet out of the winnings', () => {
    const engine = createEngine(['A', 'B', 'C'], [100, 200, 300]);
    // A: pocket aces, B: pocket kings, C: pocket deuces
    stackDeck(engine, ['Ah', 'Ad', 'Kh', 'Kd', '2h', '2d', ...BOARD]);
    engine.startHand();
    act(engine, 'all-in');
    act(engine, 'all-in');
    act(engine, 'all-in');

    const s = state(engine);
    expect(s.pots).toEqual([
      { label: 'Main pot', amount: 300, handDescription: 'Pair, A\'s', winners: [{ playerId: 'A', playerName: 'A', amount: 300 }] },
      { label: 'Side pot', amount: 200, handDescription: 'Pair, K\'s', winners: [{ playerId: 'B', playerName: 'B', amount: 200 }] }
    ]);
    expect(s.winners?.map(w => w.playerId)).toEqual(['A', 'B']);
    expect(logText(engine)).toContain('Uncalled bet of 100 returned to C');
    expect(logText(engine)).toContain('B won 200 with Pair, K\'s (side pot)');
  });

  it('reports the five cards that make the winning hand', () => {
    const engine = createEngine(['A', 'B']);
    stackDeck(engine, ['Ah', 'Ad', 'Kh', 'Kd', ...BOARD]);
    engine.startHand();
    act(engine, 'all-in');
    act(engine, 'call');

    const cards = state(engine).winners?.[0].winningCards;
    expect(cards).toHaveLength(5);
    // The pair plus the three highest kickers from the board
    expect([...cards!].sort()).toEqual(['A♥', 'A♦', 'J♠', '9♥', '7♦'].sort());
  });

  it('shows the ace of a wheel as an ace', () => {
    const engine = createEngine(['A', 'B']);
    stackDeck(engine, ['Ah', '2d', 'Kh', 'Kd', '3c', '4d', '5h', 'Js', '9c']);
    engine.startHand();
    act(engine, 'all-in');
    act(engine, 'call');

    const winner = state(engine).winners?.[0];
    expect(winner?.playerId).toBe('A');
    expect([...winner!.winningCards!].sort()).toEqual(['A♥', '2♦', '3♣', '4♦', '5♥'].sort());
  });

  it('does not invent a side pot from chips a folded player left behind', () => {
    const engine = createEngine(['A', 'B', 'C']);
    stackDeck(engine, ['Ah', 'Ad', 'Kh', 'Kd', '2h', '2d', ...BOARD]);
    engine.startHand();
    act(engine, 'raise', 60); // A
    act(engine, 'call'); // B
    act(engine, 'fold'); // C leaves the big blind in the pot
    for (let street = 0; street < 3; street++) {
      act(engine, 'check');
      act(engine, 'check');
    }

    const s = state(engine);
    expect(s.stage).toBe('showdown');
    expect(s.pots).toHaveLength(1);
    expect(s.pots?.[0]).toMatchObject({ label: 'Pot', amount: 140 });
  });

  it('lists both players when a pot is split', () => {
    const engine = createEngine(['A', 'B']);
    stackDeck(engine, ['2h', '3d', '2c', '3s', '5h', '6d', '7c', '8s', '4h']);
    engine.startHand();
    act(engine, 'all-in');
    act(engine, 'call');

    expect(state(engine).pots?.[0].winners.map(w => [w.playerId, w.amount])).toEqual([['A', 1000], ['B', 1000]]);
    expect(logText(engine).slice(-1)[0]).toMatch(/^A and B split 2000 with Straight/);
  });
});
