import React, { useEffect, useState } from 'react';
import { GameState } from '../../services/socketService';
import PlayerSeat from './PlayerSeat';
import CommunityCards from './CommunityCards';
import PotDisplay from './PotDisplay';
import PlayerControls from './PlayerControls';
import ActionLog from './ActionLog';
import './GameTable.css';

interface GameTableProps {
  gameState: GameState;
  currentPlayerId: string;
  onAction: (action: string, amount?: number) => void;
  onRebuy: () => void;
  onSitIn: () => void;
  isHost?: boolean;
  onTogglePause?: () => void;
  onAdjustBlinds?: (direction: 1 | -1) => void;
  isSpectator?: boolean;
  onLeaveGame: () => void;
}

const SEAT_COUNT = 6;

const formatTime = (ms: number) => {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};

// Seats sit on a fixed hexagonal ring; the viewer's own seat is always at the bottom
const seatStyle = (seat: number, viewerSeat: number): React.CSSProperties => {
  const relative = (seat - viewerSeat + SEAT_COUNT) % SEAT_COUNT;
  const rad = ((180 + relative * (360 / SEAT_COUNT)) * Math.PI) / 180;
  return {
    left: `${50 + 50 * Math.sin(rad)}%`,
    top: `${50 - 50 * Math.cos(rad)}%`
  };
};

const GameTable: React.FC<GameTableProps> = ({ gameState, currentPlayerId, onAction, onRebuy, onSitIn, isHost = false, onTogglePause, onAdjustBlinds, isSpectator = false, onLeaveGame }) => {
  const paused = !!gameState.paused;

  // Use server-relative time so client clock skew doesn't matter; while paused the countdowns stand still
  const useCountdown = (endsAt: number, tickMs: number) => {
    const [remaining, setRemaining] = useState(0);
    useEffect(() => {
      if (!endsAt) {
        setRemaining(0);
        return;
      }
      const receivedAt = Date.now();
      const initial = endsAt - gameState.serverTime;
      setRemaining(initial);
      if (paused) return;
      const timer = setInterval(() => setRemaining(initial - (Date.now() - receivedAt)), tickMs);
      return () => clearInterval(timer);
    }, [endsAt, gameState.serverTime, paused]);
    return remaining;
  };
  const remainingMs = useCountdown(gameState.levelEndsAt, 500);
  const turnRemainingMs = useCountdown(gameState.turnEndsAt, 250);
  const nextHandMs = useCountdown(gameState.nextHandAt, 250);
  const turnPlayer = gameState.players[gameState.currentPlayerIndex];
  const myPlayer = gameState.players.find(p => p.id === currentPlayerId);
  // All-in runout: betting is over, hands are face up and the board is dealt street by street
  const isRunout = !!gameState.runout;
  const isMyTurn = !!myPlayer && turnPlayer?.id === currentPlayerId && !paused && !isRunout;
  const isShowdown = gameState.stage === 'showdown';
  const winners = (isShowdown && gameState.winners) || [];
  const pots = (isShowdown && gameState.pots) || [];
  const winnerIds = new Set(winners.map(w => w.playerId));
  // Highlight the best hand at the table: the one that takes the main pot (both hands if it is split)
  const mainPotWinnerIds = new Set((pots[0]?.winners || []).map(w => w.playerId));
  const winningCards = new Set(
    winners.filter(w => mainPotWinnerIds.has(w.playerId)).flatMap(w => w.winningCards || [])
  );
  const canRebuy = isShowdown && myPlayer?.chips === 0 && gameState.rebuyOpen;
  const dealer = gameState.players[gameState.dealerPosition];

  // Seats keep their original number for the whole game, so eliminated players leave an empty seat
  const playerBySeat = new Map(gameState.players.map(p => [p.position, p]));
  const viewerSeat = myPlayer?.position ?? 0;

  return (
    <div className="game-container">
      <div className="table-header">
        <div className="hud-group">
          <span className="stage-badge">{gameState.stage.toUpperCase()}</span>
          <span className="hud-item">Hand {gameState.handNumber}</span>
          <span className="hud-item hud-strong">
            Level {gameState.blindLevel} · Blinds {gameState.smallBlind}/{gameState.bigBlind}
          </span>
          {(gameState.nextSmallBlind !== gameState.smallBlind || gameState.nextBigBlind !== gameState.bigBlind) && (
            <span className="hud-item blinds-pending">
              Next hand {gameState.nextSmallBlind}/{gameState.nextBigBlind}
            </span>
          )}
          {isHost && onAdjustBlinds && (
            <span className="blind-adjust">
              <button title="Lower blinds next hand" onClick={() => onAdjustBlinds(-1)}>−</button>
              <button title="Raise blinds next hand" onClick={() => onAdjustBlinds(1)}>+</button>
            </span>
          )}
        </div>
        <div className="hud-group">
          <span className="hud-item">
            {remainingMs > 0 ? `Next level ${formatTime(remainingMs)}` : 'Blinds up next hand'}
          </span>
          <span className="hud-item">{gameState.rebuyOpen ? 'Rebuys open' : 'Rebuys closed'}</span>
        </div>
        <div className="hud-group">
          {gameState.turnEndsAt > 0 && turnPlayer && (
            <span className={`turn-timer ${turnRemainingMs <= 10000 && !paused ? 'urgent' : ''}`}>
              ⏱ {turnPlayer.id === currentPlayerId ? 'Your turn' : turnPlayer.name} {formatTime(turnRemainingMs)}
            </span>
          )}
          {isHost && onTogglePause && (
            <button className={`pause-btn ${paused ? 'active' : ''}`} onClick={onTogglePause}>
              {paused ? '▶ Resume' : '⏸ Pause'}
            </button>
          )}
          <button className="leave-btn" onClick={onLeaveGame}>Leave</button>
        </div>
      </div>

      <div className="table-stage">
        <div className="table-fit">
          <div className="table-layout" />

          <div className="center-stack">
            {winners.length > 0 ? (
              <div className="winners-section">
                {pots.length > 0 ? pots.map((pot) => (
                  <div key={pot.label} className="winner-info">
                    {pots.length > 1 && <span className="winner-pot">{pot.label}</span>}
                    <span className="winner-name">{pot.winners.map(w => w.playerName).join(' & ')}</span>
                    <span className="winner-hand">{pot.handDescription}</span>
                    <span className="winner-amount">
                      {pot.winners.length > 1 ? `split $${pot.amount}` : `+$${pot.amount}`}
                    </span>
                  </div>
                )) : winners.map((winner) => (
                  <div key={winner.playerId} className="winner-info">
                    <span className="winner-name">{winner.playerName}</span>
                    <span className="winner-hand">{winner.handDescription}</span>
                    <span className="winner-amount">+${winner.amount}</span>
                  </div>
                ))}
                <p className="reset-message">
                  {canRebuy ? 'Rebuy now to stay in. ' : ''}
                  {paused ? 'Game paused.' : `Next hand in ${formatTime(nextHandMs)}.`}
                </p>
                {canRebuy && (
                  <button className="btn btn-primary" onClick={onRebuy}>Rebuy</button>
                )}
              </div>
            ) : (
              <PotDisplay pot={gameState.pot} />
            )}
            <CommunityCards cards={gameState.communityCards} winningCards={winningCards} />

            {isRunout && <p className="table-notice runout-notice">All in — running out the board</p>}
            {paused && <p className="table-notice paused-notice">⏸ Game paused by the host</p>}
            {isSpectator ? (
              <p className="table-notice">👀 Watching as a spectator. Hole cards are hidden.</p>
            ) : !myPlayer ? (
              <p className="table-notice">
                You've been eliminated. You'll keep watching until the tournament ends.
              </p>
            ) : myPlayer.isSittingOut && (
              <div className="table-notice">
                <span>You missed two turns and are sitting out.</span>
                <button className="btn btn-primary" onClick={onSitIn}>I'm Back</button>
              </div>
            )}
          </div>

          <div className="players-section">
            {Array.from({ length: SEAT_COUNT }, (_, seat) => {
              const player = playerBySeat.get(seat);
              return (
                <div
                  key={seat}
                  className="player-seat-wrapper"
                  style={seatStyle(seat, viewerSeat)}
                >
                  {player && dealer?.id === player.id && <div className="dealer-button">D</div>}
                  <PlayerSeat
                    player={player}
                    isMe={player?.id === currentPlayerId}
                    isCurrentPlayer={!!player && player.id === turnPlayer?.id && !isShowdown && !isRunout}
                    isWinner={!!player && winnerIds.has(player.id)}
                    winningCards={winningCards}
                  />
                </div>
              );
            })}
          </div>

        </div>
      </div>

      <ActionLog entries={gameState.log || []} />

      {!isSpectator && myPlayer && !isShowdown && !isRunout && (
        <div className="controls-section">
          <PlayerControls
            currentPlayer={isMyTurn ? myPlayer : undefined}
            isMyTurn={isMyTurn}
            amountToCall={Math.max(0, gameState.currentBet - (myPlayer?.currentBet || 0))}
            tableBet={gameState.currentBet}
            minRaiseTo={gameState.minRaiseTo}
            canRaise={gameState.canRaise}
            bigBlind={gameState.bigBlind}
            pot={gameState.pot}
            onAction={onAction}
          />
        </div>
      )}
    </div>
  );
};

export default GameTable;
