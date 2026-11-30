import { Deck } from './Deck';
import { HandEvaluator } from './HandEvaluator';
import { LevelClock } from './LevelClock';
import { settleShowdown } from './showdown';
import { formatCard } from './formatCard';
import { GameState, Player, BettingAction, GameConfig, LogEntry } from '../../../../shared/types/game.types';
import { GAME_CONFIG } from '../../../../shared/constants/gameConfig';

export class GameEngine {
  private gameState: GameState;
  private deck: Deck;
  private handEvaluator: HandEvaluator;
  private handContributions: Map<string, number> = new Map();
  private actedThisRound: Set<string> = new Set();
  private pendingCallers: Set<string> = new Set();
  private lastAggressorId: string | null = null;
  // Size of the last full raise this round; the next raise must be at least this big
  private lastRaiseSize = 0;
  // Players who may not raise because a short all-in did not re-open the betting to them
  private raiseLocked: Set<string> = new Set();
  private turnDeadline = 0;
  private nextHandDeadline = 0;
  private paused = false;
  // With paced runouts the board is dealt one street at a time (via stepRunout) once betting is over
  private readonly pacedRunout: boolean;
  private runoutPending = false;
  private handsShown = false;
  private log: LogEntry[] = [];
  private logSeq = 0;

  private addLog(text: string, kind: LogEntry['kind'] = 'action'): void {
    this.log.push({ id: ++this.logSeq, text, kind });
    if (this.log.length > GAME_CONFIG.ACTION_LOG_SIZE) this.log.shift();
  }

  isRunningOut(): boolean {
    return this.runoutPending;
  }

  /** Deals the next street of an all-in runout; after the river it settles the hand. */
  stepRunout(): void {
    if (!this.runoutPending) return;
    this.advanceStage();
    if (this.gameState.stage === 'showdown') this.runoutPending = false;
  }

  // Betting is over with more than one player in: turn the hands face up and deal street by street
  private beginRunout(): void {
    this.runoutPending = true;
    this.logShownHands();
  }

  private logShownHands(): void {
    if (this.handsShown) return;
    this.handsShown = true;
    this.gameState.players.filter(p => !p.isFolded).forEach(p => {
      this.addLog(`${p.name} shows ${p.cards.map(formatCard).join(' ')}`);
    });
  }

  setTurnDeadline(deadline: number): void {
    this.turnDeadline = deadline;
  }

  setNextHandAt(deadline: number): void {
    this.nextHandDeadline = deadline;
  }

  isPaused(): boolean {
    return this.paused;
  }

  // Host steps up/down the blind schedule; takes effect when the next hand is dealt
  private blindAdjust = 0;

  private effectiveBlindLevel(): number {
    return Math.min(GAME_CONFIG.MAX_BLIND_LEVEL, Math.max(1, this.getCurrentLevel() + this.blindAdjust));
  }

  adjustBlinds(direction: 1 | -1): void {
    const next = this.effectiveBlindLevel() + direction;
    if (next < 1 || next > GAME_CONFIG.MAX_BLIND_LEVEL) return;
    this.blindAdjust += direction;
  }

  pause(): void {
    this.paused = true;
    this.levelClock.pause();
  }

  resume(): void {
    this.paused = false;
    this.levelClock.resume();
  }
  private handsPlayed = 0;
  private readonly startingSmallBlind: number;
  private readonly startingBigBlind: number;
  private readonly startingChips: number;
  private readonly levelClock: LevelClock;
  // Overridable clock so level timing can be tested
  now: () => number = () => Date.now();

  constructor(roomId: string, players: Player[], config: GameConfig, options: { pacedRunout?: boolean } = {}) {
    this.pacedRunout = !!options.pacedRunout;
    this.deck = new Deck();
    this.handEvaluator = new HandEvaluator();
    this.startingSmallBlind = config.smallBlind;
    this.startingBigBlind = config.bigBlind;
    this.startingChips = config.startingChips;
    this.levelClock = new LevelClock(config.levelMinutes, () => this.now());
    
    this.gameState = {
      roomId,
      players: players.map((p, idx) => ({
        ...p,
        chips: config.startingChips,
        cards: [],
        position: idx,
        isFolded: false,
        isAllIn: false,
        currentBet: 0
      })),
      communityCards: [],
      pot: 0,
      currentBet: 0,
      dealerPosition: 0,
      currentPlayerIndex: 0,
      stage: 'waiting', // waiting, preflop, flop, turn, river, showdown
      smallBlind: config.smallBlind,
      bigBlind: config.bigBlind,
      nextSmallBlind: config.smallBlind,
      nextBigBlind: config.bigBlind,
      handNumber: 0,
      blindLevel: 1,
      levelEndsAt: 0,
      serverTime: 0,
      rebuyOpen: true,
      minRaiseTo: 0,
      canRaise: true,
      turnEndsAt: 0,
      nextHandAt: 0,
      paused: false,
      runout: false,
      log: []
    };
  }

  startHand(): void {
    this.handsPlayed++;
    this.levelClock.start();
    const blindLevel = this.getCurrentLevel();
    this.gameState.blindLevel = blindLevel;
    this.gameState.handNumber = this.handsPlayed;
    this.gameState.smallBlind = LevelClock.blindsForLevel(this.startingSmallBlind, this.effectiveBlindLevel());
    this.gameState.bigBlind = LevelClock.blindsForLevel(this.startingBigBlind, this.effectiveBlindLevel());

    // Reset for new hand
    this.deck.shuffle();
    this.gameState.communityCards = [];
    this.gameState.pot = 0;
    this.gameState.currentBet = 0;
    this.gameState.winners = undefined;
    this.gameState.pots = undefined;
    this.runoutPending = false;
    this.handsShown = false;
    this.addLog(
      `Hand ${this.handsPlayed} · Blinds ${this.gameState.smallBlind}/${this.gameState.bigBlind}`,
      'hand'
    );

    // Reset players
    this.gameState.players.forEach(player => {
      player.cards = [];
      player.isFolded = false;
      player.isAllIn = false;
      player.currentBet = 0;
      this.handContributions.set(player.id, 0);
    });

    // Post blinds
    this.postBlinds();
    
    // Deal hole cards
    this.dealHoleCards();
    
    // Set game stage
    this.gameState.stage = 'preflop';
    
    // Set first player to act (after big blind)
    const bigBlindIndex = (this.gameState.dealerPosition
      + (this.gameState.players.length === 2 ? 1 : 2)) % this.gameState.players.length;
    this.gameState.currentPlayerIndex = this.getNextPlayerIndex(bigBlindIndex);

    // Initialize per-round tracking
    this.actedThisRound.clear();
    this.pendingCallers.clear();
    this.gameState.players.forEach(player => {
      if (!player.isFolded && !player.isAllIn && player.chips > 0) {
        this.pendingCallers.add(player.id);
      }
    });
    this.lastAggressorId = null;
    this.lastRaiseSize = this.gameState.bigBlind;
    this.raiseLocked.clear();
    this.autoAdvanceWhenNoActionsNeeded();
  }

  private postBlinds(): void {
    const smallBlindIdx = (this.gameState.dealerPosition + 1) % this.gameState.players.length;
    const bigBlindIdx = (this.gameState.dealerPosition
      + (this.gameState.players.length === 2 ? 1 : 2)) % this.gameState.players.length;
    const actualSmallBlindIdx = this.gameState.players.length === 2
      ? this.gameState.dealerPosition
      : smallBlindIdx;
    
    const sbPlayer = this.gameState.players[actualSmallBlindIdx];
    const bbPlayer = this.gameState.players[bigBlindIdx];
    
    // Small blind
    const sbAmount = Math.min(sbPlayer.chips, this.gameState.smallBlind);
    sbPlayer.chips -= sbAmount;
    sbPlayer.currentBet = sbAmount;
    sbPlayer.isAllIn = sbPlayer.chips === 0;
    this.gameState.pot += sbAmount;
    this.recordContribution(sbPlayer.id, sbAmount);
    this.addLog(`${sbPlayer.name} posted the small blind ${sbAmount}${sbPlayer.isAllIn ? ' and is all in' : ''}`);
    
    // Big blind
    const bbAmount = Math.min(bbPlayer.chips, this.gameState.bigBlind);
    bbPlayer.chips -= bbAmount;
    bbPlayer.currentBet = bbAmount;
    bbPlayer.isAllIn = bbPlayer.chips === 0;
    this.gameState.pot += bbAmount;
    this.recordContribution(bbPlayer.id, bbAmount);
    this.addLog(`${bbPlayer.name} posted the big blind ${bbAmount}${bbPlayer.isAllIn ? ' and is all in' : ''}`);
    // Calling costs the full big blind even when the big blind player is all in for less
    this.gameState.currentBet = this.gameState.bigBlind;
  }

  private dealHoleCards(): void {
    this.gameState.players.forEach(player => {
      if (!player.isFolded) {
        player.cards = [this.deck.drawCard(), this.deck.drawCard()];
      }
    });
  }

  handlePlayerAction(playerId: string, action: BettingAction): GameState {
    if (this.paused) throw new Error('The game is paused');
    if (this.runoutPending) throw new Error('Betting is over for this hand');
    const player = this.gameState.players.find(p => p.id === playerId);
    if (!player) throw new Error('Player not found');

    // Enforce turn order: only current player may act
    const currentPlayer = this.gameState.players[this.gameState.currentPlayerIndex];
    if (!currentPlayer || currentPlayer.id !== playerId) {
      throw new Error('Not your turn');
    }

    // Validate action
    if (player.isFolded) {
      throw new Error('Player has already folded');
    }
    if (player.chips === 0 && action.type !== 'fold') {
      throw new Error('Cannot act when out of chips');
    }
    
    switch (action.type) {
      case 'fold':
        player.isFolded = true;
        // A folded player no longer needs to respond
        this.pendingCallers.delete(playerId);
        this.addLog(`${player.name} folded`);
        break;

      case 'check':
        if (player.currentBet !== this.gameState.currentBet) {
          throw new Error('Cannot check when there is a bet to call');
        }
        // Check counts as an action when there is no outstanding bet
        this.pendingCallers.delete(playerId);
        this.addLog(`${player.name} checked`);
        break;
      
      case 'call':
        const callAmount = Math.min(
          this.gameState.currentBet - player.currentBet,
          player.chips
        );
        player.chips -= callAmount;
        player.currentBet += callAmount;
        this.gameState.pot += callAmount;
        this.recordContribution(playerId, callAmount);
        if (player.chips === 0) player.isAllIn = true;
        // Caller has responded to the raise
        this.pendingCallers.delete(playerId);
        this.addLog(callAmount > 0
          ? `${player.name} called ${callAmount}${player.isAllIn ? ' and is all in' : ''}`
          : `${player.name} checked`);
        break;
      
      case 'raise':
        const raiseAmount = action.amount!;
        if (!Number.isInteger(raiseAmount)) {
          throw new Error('Invalid raise amount');
        }
        if (this.raiseLocked.has(playerId)) {
          throw new Error('Betting was not re-opened by the short all-in; you can only call or fold');
        }
        // Validate raise: must be more than current bet amount
        if (raiseAmount <= this.gameState.currentBet) {
          throw new Error('Raise must be more than current bet');
        }
        if (raiseAmount > player.chips + player.currentBet) {
          throw new Error('Insufficient chips for this raise');
        }
        // A raise must be at least the last raise size, unless it puts the player all in
        const minRaiseTo = this.gameState.currentBet + this.lastRaiseSize;
        const isAllInRaise = raiseAmount === player.chips + player.currentBet;
        if (raiseAmount < minRaiseTo && !isAllInRaise) {
          throw new Error(`Minimum raise is to ${minRaiseTo}`);
        }
        const previousBet = this.gameState.currentBet;
        const betToAdd = raiseAmount - player.currentBet;
        player.chips -= betToAdd;
        player.currentBet = raiseAmount;
        this.gameState.pot += betToAdd;
        this.recordContribution(playerId, betToAdd);
        this.gameState.currentBet = raiseAmount;
        if (player.chips === 0) player.isAllIn = true;
        this.registerAggression(playerId, previousBet);
        this.addLog(
          `${player.name} ${previousBet === 0 ? 'bet' : 'raised to'} ${raiseAmount}${player.isAllIn ? ' and is all in' : ''}`
        );
        break;

      case 'all-in':
        if (this.raiseLocked.has(playerId) && player.currentBet + player.chips > this.gameState.currentBet) {
          throw new Error('Betting was not re-opened by the short all-in; you can only call or fold');
        }
        const allInAmount = player.chips;
        const betBeforeAllIn = this.gameState.currentBet;
        player.chips = 0;
        player.currentBet += allInAmount;
        player.isAllIn = true;
        this.gameState.pot += allInAmount;
        this.recordContribution(playerId, allInAmount);
        // If all-in amount is higher than current bet, it becomes new current bet
        if (player.currentBet > betBeforeAllIn) {
          this.gameState.currentBet = player.currentBet;
          this.registerAggression(playerId, betBeforeAllIn);
        } else {
          // If all-in did not increase the bet, they have responded
          this.pendingCallers.delete(playerId);
        }
        this.addLog(`${player.name} went all in for ${player.currentBet}`);
        break;

      default:
        throw new Error('Invalid action type');
    }

    // Mark that this player acted this round
    this.actedThisRound.add(playerId);

    // Move to next player
    this.advanceToNextPlayer();
    
    // Check if betting round is complete
    if (this.gameState.players.filter(p => !p.isFolded).length === 1) {
      // Everyone else folded: the hand ends immediately
      this.gameState.stage = 'showdown';
      this.resolveShowdown();
    } else if (this.isBettingRoundComplete()) {
      this.finishBettingRound();
    }

    return this.getGameState();
  }

  /**
   * Called after a bet or raise has been applied (currentBet already updated).
   * A full raise re-opens the betting for everyone; a short all-in does not
   * re-open it for players who already responded to the previous bet.
   */
  private registerAggression(playerId: string, previousBet: number): void {
    const increase = this.gameState.currentBet - previousBet;
    if (increase >= this.lastRaiseSize) {
      this.lastRaiseSize = increase;
      this.raiseLocked.clear();
    } else if (previousBet > 0) {
      this.actedThisRound.forEach(id => {
        if (id !== playerId && !this.pendingCallers.has(id)) {
          this.raiseLocked.add(id);
        }
      });
    }

    this.lastAggressorId = playerId;
    this.pendingCallers.clear();
    this.gameState.players.forEach(p => {
      if (!p.isFolded && !p.isAllIn && p.id !== playerId) {
        this.pendingCallers.add(p.id);
      }
    });
  }

  private advanceToNextPlayer(): void {
    this.gameState.currentPlayerIndex = this.getNextPlayerIndex(
      this.gameState.currentPlayerIndex
    );
  }

  private getNextPlayerIndex(startIdx: number): number {
    const playerCount = this.gameState.players.length;
    for (let offset = 1; offset <= playerCount; offset++) {
      const index = (startIdx + offset + playerCount) % playerCount;
      const player = this.gameState.players[index];
      if (!player.isFolded && !player.isAllIn && player.chips > 0) {
        return index;
      }
    }
    return (startIdx + 1 + playerCount) % playerCount;
  }

  private isBettingRoundComplete(): boolean {
    // Get players who haven't folded
    const unfoldedPlayers = this.gameState.players.filter(p => !p.isFolded);

    // If 1 or fewer players haven't folded, betting round is complete
    if (unfoldedPlayers.length <= 1) return true;

    // Nobody is left who could bet or who owes a call
    if (this.noActionPossible()) return true;

    // Active players who can make a decision (have chips > 0 and not all-in)
    const activeDecisionMakers = unfoldedPlayers.filter(p => p.chips > 0 && !p.isAllIn);

    // If there is no outstanding bet (currentBet === 0), require everyone to have acted at least once
    if (this.gameState.currentBet === 0) {
      return activeDecisionMakers.every(p => this.actedThisRound.has(p.id));
    }

    // There is an outstanding bet: require all decision-makers to have responded
    const allMatched = activeDecisionMakers.every(p => p.currentBet === this.gameState.currentBet);
    const allResponded = this.pendingCallers.size === 0;
    
    // If no decision-makers remain (everyone is all-in or folded), the round is complete
    if (activeDecisionMakers.length === 0) {
      return true;
    }

    return allMatched && allResponded;
  }

  // Moves on to the next street; if nobody can bet any more the rest of the board is run out
  private finishBettingRound(): void {
    if (this.pacedRunout && this.noActionPossible()) {
      this.beginRunout();
      return;
    }
    this.advanceStage();
    this.autoAdvanceWhenNoActionsNeeded();
  }

  private advanceStage(): void {
    // Reset current bets for new betting round
    this.gameState.players.forEach(p => p.currentBet = 0);
    this.gameState.currentBet = 0;
    // Reset per-round tracking
    this.actedThisRound.clear();
    this.pendingCallers.clear();
    this.lastAggressorId = null;
    this.lastRaiseSize = this.gameState.bigBlind;
    this.raiseLocked.clear();
    
    switch (this.gameState.stage) {
      case 'preflop':
        this.gameState.communityCards = [
          this.deck.drawCard(),
          this.deck.drawCard(),
          this.deck.drawCard()
        ];
        this.gameState.stage = 'flop';
        this.addLog(`Flop: ${this.gameState.communityCards.map(formatCard).join(' ')}`, 'street');
        break;
      
      case 'flop':
        this.gameState.communityCards.push(this.deck.drawCard());
        this.gameState.stage = 'turn';
        this.addLog(`Turn: ${formatCard(this.gameState.communityCards[3])}`, 'street');
        break;
      
      case 'turn':
        this.gameState.communityCards.push(this.deck.drawCard());
        this.gameState.stage = 'river';
        this.addLog(`River: ${formatCard(this.gameState.communityCards[4])}`, 'street');
        break;
      
      case 'river':
        this.gameState.stage = 'showdown';
        this.resolveShowdown();
        break;
    }
    
    // First to act after the flop is the first live player left of the dealer (the big blind heads-up)
    if (this.gameState.stage !== 'showdown') {
      this.gameState.currentPlayerIndex = this.getNextPlayerIndex(this.gameState.dealerPosition);
    }
  }

  /**
   * True when the betting is over for this hand: everyone still in is all in, or the one
   * player with chips left has already covered every all-in and has nobody to bet against.
   */
  private noActionPossible(): boolean {
    const unfoldedPlayers = this.gameState.players.filter(p => !p.isFolded);
    const decisionMakers = unfoldedPlayers.filter(p => p.chips > 0 && !p.isAllIn);
    if (decisionMakers.length === 0) return true;
    if (decisionMakers.length > 1) return false;
    const last = decisionMakers[0];
    return unfoldedPlayers.every(p => p === last || p.currentBet <= last.currentBet);
  }

  /**
   * Automatically advance stages when no players can act (all are all-in or folded,
   * or only one player has chips left). Deals remaining community cards to the river
   * and resolves showdown.
   */
  private autoAdvanceWhenNoActionsNeeded(): void {
    if (this.pacedRunout) {
      if (this.gameState.stage !== 'showdown' && this.noActionPossible()) this.beginRunout();
      return;
    }
    while (this.gameState.stage !== 'showdown') {
      if (!this.noActionPossible()) {
        break;
      }
      // Advance to next stage
      const prevStage = this.gameState.stage;
      this.advanceStage();
      // Safety: if stage didn't change, break to avoid infinite loop
      if (this.gameState.stage === prevStage) {
        break;
      }
    }
  }

  private resolveShowdown(): void {
    this.runoutPending = false;
    const activePlayers = this.gameState.players.filter(p => !p.isFolded);

    if (activePlayers.length === 1) {
      // Only one player left, they win
      activePlayers[0].chips += this.gameState.pot;
      this.addLog(`${activePlayers[0].name} won ${this.gameState.pot}`, 'win');
      this.gameState.winners = [{
        playerId: activePlayers[0].id,
        playerName: activePlayers[0].name,
        amount: this.gameState.pot,
        handDescription: 'Won by fold'
      }];
      return;
    }
    
    this.logShownHands();
    const result = settleShowdown(
      this.gameState.players,
      this.gameState.communityCards,
      this.handContributions,
      this.handEvaluator
    );
    this.gameState.winners = result.winners;
    this.gameState.pots = result.pots;

    result.refunds.forEach(refund => {
      this.addLog(`Uncalled bet of ${refund.amount} returned to ${refund.playerName}`);
    });
    result.pots.forEach(pot => {
      const names = pot.winners.map(w => w.playerName);
      const who = names.length > 1
        ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} split`
        : `${names[0]} won`;
      const which = result.pots.length > 1 ? ` (${pot.label.toLowerCase()})` : '';
      this.addLog(`${who} ${pot.amount} with ${pot.handDescription}${which}`, 'win');
    });
  }

  private recordContribution(playerId: string, amount: number): void {
    this.handContributions.set(
      playerId,
      (this.handContributions.get(playerId) || 0) + amount
    );
  }

  /**
   * Move to next hand
   */
  nextHand(): void {
    const previousPlayers = this.gameState.players;
    const previousDealer = previousPlayers[this.gameState.dealerPosition];
    const playersWithChips = previousPlayers.filter(player => player.chips > 0 && !player.isDisconnected);
    this.gameState.players = playersWithChips;
    
    if (this.gameState.players.length < 2) {
      throw new Error('Game cannot continue with fewer than 2 players');
    }

    const previousDealerIndex = previousPlayers.indexOf(previousDealer);
    let nextDealerId: string | undefined;
    for (let offset = 1; offset <= previousPlayers.length; offset++) {
      const candidate = previousPlayers[(previousDealerIndex + offset) % previousPlayers.length];
      if (candidate.chips > 0 && !candidate.isDisconnected) {
        nextDealerId = candidate.id;
        break;
      }
    }
    if (!nextDealerId) {
      throw new Error('No players with chips remain');
    }
    this.gameState.dealerPosition = this.gameState.players.findIndex(player => player.id === nextDealerId);
    
    // Reset all players for new hand
    this.gameState.players.forEach(player => {
      player.isFolded = false;
      player.isAllIn = false;
      player.currentBet = 0;
      player.cards = [];
    });
    
    // Start new hand
    this.startHand();
  }

  getGameState(): GameState {
    const current = this.gameState.players[this.gameState.currentPlayerIndex];
    return {
      ...this.gameState,
      ...this.levelClock.snapshot(),
      minRaiseTo: this.gameState.currentBet + this.lastRaiseSize,
      canRaise: !!current && !this.raiseLocked.has(current.id),
      turnEndsAt: this.turnDeadline,
      nextHandAt: this.nextHandDeadline,
      nextSmallBlind: LevelClock.blindsForLevel(this.startingSmallBlind, this.effectiveBlindLevel()),
      nextBigBlind: LevelClock.blindsForLevel(this.startingBigBlind, this.effectiveBlindLevel()),
      paused: this.paused,
      runout: this.runoutPending,
      log: [...this.log]
    };
  }

  setSittingOut(playerId: string, sittingOut: boolean): void {
    const player = this.gameState.players.find(p => p.id === playerId);
    if (player) player.isSittingOut = sittingOut;
  }

  // A dropped connection: the seat stays, but the player sits out (fast auto check/fold) until they return
  setOffline(playerId: string, offline: boolean): void {
    const player = this.gameState.players.find(p => p.id === playerId);
    if (!player) return;
    player.isOffline = offline;
    if (offline) player.isSittingOut = true;
  }

  /**
   * A player left mid-game. Their hand is folded (unless already all in) and they are
   * dropped from the table before the next hand; their chips leave with them.
   */
  forfeitPlayer(playerId: string): void {
    const player = this.gameState.players.find(p => p.id === playerId);
    if (!player) return;
    player.isDisconnected = true;
    this.addLog(`${player.name} left the table`);

    const handInProgress = ['preflop', 'flop', 'turn', 'river'].includes(this.gameState.stage);
    if (!handInProgress || player.isFolded || player.isAllIn) return;

    if (this.runoutPending) {
      // The one player who still had chips behind walks away mid-runout
      player.isFolded = true;
      if (this.gameState.players.filter(p => !p.isFolded).length === 1) {
        this.gameState.stage = 'showdown';
        this.resolveShowdown();
      }
      return;
    }

    const current = this.gameState.players[this.gameState.currentPlayerIndex];
    if (current?.id === playerId) {
      // Leaving still folds the hand while the host has the game paused
      const wasPaused = this.paused;
      this.paused = false;
      try {
        this.handlePlayerAction(playerId, { type: 'fold' });
      } finally {
        this.paused = wasPaused;
      }
      return;
    }

    player.isFolded = true;
    this.pendingCallers.delete(playerId);
    if (this.gameState.players.filter(p => !p.isFolded).length === 1) {
      this.gameState.stage = 'showdown';
      this.resolveShowdown();
    } else if (this.isBettingRoundComplete()) {
      this.finishBettingRound();
    }
  }

  getCurrentLevel(): number {
    return this.levelClock.currentLevel();
  }

  isRebuyOpen(): boolean {
    return this.levelClock.isRebuyOpen();
  }

  getBustedPlayers(): Player[] {
    return this.gameState.players.filter(player => player.chips === 0 && !player.isDisconnected);
  }

  rebuy(playerId: string): GameState {
    const player = this.gameState.players.find(p => p.id === playerId);
    if (!player) throw new Error('Player not found');
    if (this.gameState.stage !== 'showdown') {
      throw new Error('You can only rebuy between hands');
    }
    if (player.chips > 0) throw new Error('You still have chips');
    if (!this.isRebuyOpen()) {
      throw new Error(`Rebuys closed after level ${GAME_CONFIG.REBUY_LEVELS}`);
    }
    player.chips = this.startingChips;
    this.addLog(`${player.name} rebought for ${this.startingChips}`);
    return this.getGameState();
  }

  getTournamentWinner(): Player | undefined {
    const remainingPlayers = this.gameState.players.filter(player => player.chips > 0 && !player.isDisconnected);
    return remainingPlayers.length === 1 ? remainingPlayers[0] : undefined;
  }
}