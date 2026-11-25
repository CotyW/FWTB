import { formatCard } from '../gameEngine/formatCard';

// Converts engine cards to client strings. During a hand only `viewerId`'s own hole cards are
// included; everyone else (and spectators, who pass no viewer) see empty hands. At a contested
// showdown, and while the board is run out after an all-in, the hands of everyone still in are
// turned face up for all; a pot won by everyone else folding reveals nothing.
export function serializeGameState(gameState: any, viewerId?: string) {
  const players: any[] = gameState.players || [];
  const contestedShowdown =
    (gameState.stage === 'showdown' || gameState.runout) && players.filter(p => !p.isFolded).length > 1;
  return {
    ...gameState,
    communityCards: (gameState.communityCards || []).map(formatCard),
    players: players.map((p: any) => ({
      ...p,
      cards: p.id === viewerId || (contestedShowdown && !p.isFolded)
        ? (p.cards || []).map(formatCard)
        : []
    }))
  };
}
