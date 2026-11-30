export interface Card {
  suit: 'hearts' | 'diamonds' | 'clubs' | 'spades';
  rank: '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | '10' | 'J' | 'Q' | 'K' | 'A';
  value: number;
}

export interface Player {
  id: string;
  socketId: string;
  name: string;
  chips: number;
  cards: Card[];
  position: number;
  isFolded: boolean;
  isAllIn: boolean;
  currentBet: number;
  isReady?: boolean;
  isSittingOut?: boolean;
  isDisconnected?: boolean; // left the table for good (forfeited)
  isOffline?: boolean; // connection dropped; seat is held while they rejoin
}

export interface GameState {
  roomId: string;
  players: Player[];
  communityCards: Card[];
  pot: number;
  currentBet: number;
  dealerPosition: number;
  currentPlayerIndex: number;
  stage: GameStage;
  smallBlind: number;
  bigBlind: number;
  nextSmallBlind: number; // blinds the next hand will use, including any host adjustment
  nextBigBlind: number;
  handNumber: number;
  blindLevel: number;
  levelEndsAt: number;
  serverTime: number;
  rebuyOpen: boolean;
  minRaiseTo: number;
  canRaise: boolean;
  turnEndsAt: number;
  nextHandAt: number; // 0 when no hand is queued
  paused: boolean;
  runout: boolean; // betting is over (all-in); hands are face up and the board is being dealt out
  log: LogEntry[]; // recent table events, oldest first
  winners?: WinnerInfo[];
  pots?: PotResult[]; // set at a contested showdown: main pot first, then side pots
}

export interface LogEntry {
  id: number;
  text: string;
  kind: 'hand' | 'action' | 'street' | 'win';
}

// Wire format: cards are serialized to display strings (e.g. "A♠") before being sent to clients
export type PublicPlayer = Omit<Player, 'cards'> & { cards: string[] };

export type ClientGameState = Omit<GameState, 'players' | 'communityCards'> & {
  players: PublicPlayer[];
  communityCards: string[];
  message?: string;
};

export type GameStage = 'waiting' | 'preflop' | 'flop' | 'turn' | 'river' | 'showdown';

export interface WinnerInfo {
  playerId: string;
  playerName: string;
  amount: number;
  handDescription: string;
  winningCards?: string[]; // the five cards that make the hand, as display strings (e.g. "A♠")
}

export interface PotResult {
  label: string; // "Pot", "Main pot", "Side pot", "Side pot 2"...
  amount: number;
  handDescription: string;
  winners: Array<{ playerId: string; playerName: string; amount: number }>;
}

export interface BettingAction {
  type: 'fold' | 'check' | 'call' | 'raise' | 'all-in';
  amount?: number;
}

export interface Room {
  id: string;
  code: string;
  hostId: string;
  players: Player[];
  config: RoomConfig;
  status: 'waiting' | 'playing' | 'finished';
  createdAt: Date;
}

export interface RoomConfig {
  maxPlayers: number;
  startingChips: number;
  smallBlind: number;
  bigBlind: number;
  levelMinutes: number;
  blindsCustom?: boolean; // host set the blinds by hand, so stack changes don't reset them
}

export interface GameConfig {
  startingChips: number;
  smallBlind: number;
  bigBlind: number;
  levelMinutes?: number;
  turnTimeout?: number; // seconds
}