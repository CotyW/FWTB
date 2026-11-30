import { Socket } from 'socket.io';
import { Room } from '../../models/Room';
import { Player } from '../../models/Player';
import { SOCKET_EVENTS } from '../../../../shared/constants/socketEvents';
import { GAME_CONFIG, clampStartingChips, clampBlinds, blindsForStack } from '../../../../shared/constants/gameConfig';
import { RoomConfig } from '../../../../shared/types/game.types';
import { logger } from '../../utils/logger';
import { SocketContext } from './context';
import { serializeGameState } from './serializeGameState';
import { spectatorChannel } from './GameFlow';

const errorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error ? error.message : fallback;

export function clampLevelMinutes(value: unknown): number {
  const minutes = Math.round(Number(value));
  if (!Number.isFinite(minutes)) return GAME_CONFIG.DEFAULT_LEVEL_MINUTES;
  return Math.min(GAME_CONFIG.MAX_LEVEL_MINUTES, Math.max(GAME_CONFIG.MIN_LEVEL_MINUTES, minutes));
}

const canStartGame = (room: Room): boolean =>
  room.players.length >= 2 && room.players.every(p => p.isReady || p.id === room.hostId);

function leaveSpectating(ctx: SocketContext, socket: Socket): boolean {
  const roomId = ctx.spectators.get(socket.id);
  if (!roomId) return false;
  socket.leave(spectatorChannel(roomId));
  ctx.spectators.delete(socket.id);
  return true;
}

function clearReconnectTimer(ctx: SocketContext, playerId: string): void {
  const timer = ctx.reconnectTimers.get(playerId);
  if (timer) clearTimeout(timer);
  ctx.reconnectTimers.delete(playerId);
}

// Takes a player out of their room for good: folds them out of a running game and frees the seat
function releaseSeat(ctx: SocketContext, room: Room, player: Player, reason: string): void {
  const { io, roomManager, activeGames, playerSockets, flow } = ctx;
  clearReconnectTimer(ctx, player.id);
  roomManager.removePlayer(room.id, player.socketId);
  playerSockets.delete(player.id);

  if (room.players.length > 0) {
    io.to(room.id).emit(SOCKET_EVENTS.PLAYER_LEFT, {
      playerId: player.id,
      playerName: player.name,
      remainingPlayers: room.players.length,
      reason
    });
    io.to(room.id).emit(SOCKET_EVENTS.ROOM_UPDATE, { room: room.toJSON() });

    // If game is playing and player was in it, fold them out through the engine
    const gameEngine = activeGames.get(room.id);
    if (room.status === 'playing' && gameEngine) {
      flow.forgetPlayer(player.id);
      const wasLive = !['showdown', 'waiting'].includes(gameEngine.getGameState().stage);
      gameEngine.forfeitPlayer(player.id);
      if (wasLive) {
        flow.publishState(room, gameEngine);
      } else {
        flow.broadcastGameState(room, SOCKET_EVENTS.GAME_UPDATE, gameEngine.getGameState());
      }
    }
  } else {
    flow.clearTurnTimer(room.id);
    activeGames.delete(room.id);
    logger.info(`Room ${room.code} is now empty and deleted`);
  }
}

export function removePlayerFromRoom(ctx: SocketContext, socket: Socket, reason: string = 'Unknown'): void {
  if (leaveSpectating(ctx, socket)) return;
  const room = ctx.roomManager.findRoomBySocketId(socket.id);
  const player = room?.getPlayerBySocketId(socket.id);
  if (!room || !player) return;
  socket.leave(room.id);
  releaseSeat(ctx, room, player, reason);
}

// A dropped connection keeps the seat for a grace period. In a game the player sits out
// (auto check/fold) meanwhile; if they have not rejoined when it runs out, they leave for good.
export function holdSeat(ctx: SocketContext, socket: Socket): void {
  const { io, roomManager, activeGames, playerSockets, flow, reconnectTimers } = ctx;
  if (leaveSpectating(ctx, socket)) return;
  const room = roomManager.findRoomBySocketId(socket.id);
  // No match also covers a seat that already moved to a newer socket
  const player = room?.getPlayerBySocketId(socket.id);
  if (!room || !player) return;
  if (room.status === 'finished') {
    releaseSeat(ctx, room, player, 'Player disconnected');
    return;
  }

  player.isOffline = true;
  playerSockets.delete(player.id);
  const gameEngine = activeGames.get(room.id);
  gameEngine?.setOffline(player.id, true);

  clearReconnectTimer(ctx, player.id);
  reconnectTimers.set(player.id, setTimeout(() => {
    reconnectTimers.delete(player.id);
    const stillHeld = roomManager.getRoomByCode(room.code) === room && room.getPlayer(player.id) === player;
    if (stillHeld && player.isOffline) releaseSeat(ctx, room, player, 'Player did not reconnect');
  }, GAME_CONFIG.RECONNECT_GRACE_MS));

  io.to(room.id).emit(SOCKET_EVENTS.PLAYER_DISCONNECTED, { playerId: player.id, playerName: player.name });
  io.to(room.id).emit(SOCKET_EVENTS.ROOM_UPDATE, { room: room.toJSON() });
  if (gameEngine) flow.broadcastGameState(room, SOCKET_EVENTS.GAME_UPDATE, gameEngine.getGameState());
  logger.info(`${player.name} dropped from room ${room.code}; seat held for rejoin`);
}

// A client whose connection dropped (or whose page reloaded) reclaims its seat with its session token
export function rejoinRoom(ctx: SocketContext, socket: Socket, data: { roomCode?: string; sessionToken?: string }): void {
  const { io, roomManager, activeGames, playerSockets, flow } = ctx;
  const fail = (message: string) => { socket.emit(SOCKET_EVENTS.REJOIN_FAILED, { message }); };
  const roomCode = String(data?.roomCode || '').trim().toUpperCase();
  if (roomManager.getRoomByCode(roomCode)?.status === 'finished') return fail('That game has finished');
  const restored = roomManager.restorePlayerSession(roomCode, String(data?.sessionToken || ''), socket.id);
  if (!restored) return fail('Your seat is no longer available');
  const { room, player, previousSocketId } = restored;

  // The same seat open in another tab: that tab is retired (its disconnect no longer matches the seat)
  if (previousSocketId !== socket.id) {
    const previous = io.sockets.sockets.get(previousSocketId);
    if (previous) {
      previous.emit(SOCKET_EVENTS.SESSION_REPLACED, { message: 'Your seat was opened in another window' });
      previous.leave(room.id);
      previous.disconnect(true);
    }
  }

  leaveSpectating(ctx, socket);
  clearReconnectTimer(ctx, player.id);
  player.isOffline = false;
  playerSockets.set(player.id, socket.id);
  socket.join(room.id);

  const gameEngine = activeGames.get(room.id);
  if (gameEngine) {
    gameEngine.setOffline(player.id, false);
    flow.playerIsActive(gameEngine, player.id);
  }

  socket.emit(SOCKET_EVENTS.REJOINED, {
    ...seatPayload(room, player),
    status: room.status,
    gameState: gameEngine ? serializeGameState(gameEngine.getGameState(), player.id) : null
  });
  socket.to(room.id).emit(SOCKET_EVENTS.ROOM_UPDATE, { room: room.toJSON() });
  if (gameEngine) flow.broadcastGameState(room, SOCKET_EVENTS.GAME_UPDATE, gameEngine.getGameState());
  logger.info(`${player.name} rejoined room ${room.code}`);
}

// What a player's client needs to (re)enter their room
function seatPayload(room: Room, player: Player) {
  return {
    roomId: room.id,
    roomCode: room.code,
    hostId: room.hostId,
    playerId: player.id,
    sessionToken: player.sessionToken,
    config: room.config,
    players: room.players.map(p => p.toJSON())
  };
}

export function registerRoomHandlers(ctx: SocketContext, socket: Socket): void {
  const { io, roomManager, activeGames, playerSockets, spectators } = ctx;

  socket.on(SOCKET_EVENTS.CREATE_ROOM, (data: any) => {
    try {
      const { playerName, buyIn, levelMinutes, smallBlind, bigBlind } = data;
      const startingChips = clampStartingChips(buyIn);
      const custom = smallBlind !== undefined || bigBlind !== undefined;
      const config: RoomConfig = {
        maxPlayers: GAME_CONFIG.MAX_PLAYERS,
        startingChips,
        ...(custom ? clampBlinds(smallBlind, bigBlind, startingChips) : blindsForStack(startingChips)),
        blindsCustom: custom,
        levelMinutes: clampLevelMinutes(levelMinutes)
      };
      const room = roomManager.createRoom(socket.id, playerName, config);

      socket.join(room.id);
      const hostPlayer = room.players[0];
      playerSockets.set(hostPlayer.id, socket.id);

      socket.emit(SOCKET_EVENTS.ROOM_CREATED, seatPayload(room, hostPlayer));
      io.to(room.id).emit(SOCKET_EVENTS.ROOM_UPDATE, { room: room.toJSON() });

      logger.info(`Room created: ${room.code} by ${playerName}`);
    } catch (error) {
      socket.emit(SOCKET_EVENTS.ROOM_ERROR, { message: errorMessage(error, 'Failed to create room') });
    }
  });

  socket.on(SOCKET_EVENTS.JOIN_ROOM, (data: { roomCode: string; playerName: string }) => {
    try {
      const { roomCode, playerName } = data;
      const room = roomManager.joinRoom(roomCode, socket.id, playerName);

      socket.join(room.id);
      const joinedPlayer = room.players[room.players.length - 1];
      playerSockets.set(joinedPlayer.id, socket.id);

      socket.emit(SOCKET_EVENTS.ROOM_JOINED, seatPayload(room, joinedPlayer));
      socket.to(room.id).emit(SOCKET_EVENTS.PLAYER_JOINED, {
        player: joinedPlayer.toJSON(),
        totalPlayers: room.players.length
      });
      io.to(room.id).emit(SOCKET_EVENTS.ROOM_UPDATE, { room: room.toJSON() });

      logger.info(`${playerName} joined room: ${room.code}`);
    } catch (error) {
      socket.emit(SOCKET_EVENTS.ROOM_ERROR, { message: errorMessage(error, 'Failed to join room') });
    }
  });

  socket.on(SOCKET_EVENTS.SPECTATE_ROOM, (data: { roomCode: string }) => {
    try {
      const room = roomManager.getRoomByCode(String(data?.roomCode || '').trim().toUpperCase());
      if (!room) throw new Error('Room not found');
      if (room.getPlayerBySocketId(socket.id)) throw new Error('You are already playing in a room');
      const gameEngine = activeGames.get(room.id);
      if (room.status !== 'playing' || !gameEngine) {
        throw new Error('No game in progress to watch in that room');
      }

      leaveSpectating(ctx, socket);
      socket.join(spectatorChannel(room.id));
      spectators.set(socket.id, room.id);
      socket.emit(SOCKET_EVENTS.SPECTATE_JOINED, {
        roomId: room.id,
        roomCode: room.code,
        gameState: serializeGameState(gameEngine.getGameState())
      });
      logger.info(`Spectator joined room: ${room.code}`);
    } catch (error) {
      socket.emit(SOCKET_EVENTS.ROOM_ERROR, { message: errorMessage(error, 'Failed to spectate room') });
    }
  });

  socket.on(SOCKET_EVENTS.LEAVE_ROOM, () => {
    removePlayerFromRoom(ctx, socket, 'Player left voluntarily');
  });

  socket.on(SOCKET_EVENTS.PLAYER_READY, (data: { ready: boolean }) => {
    try {
      const room = roomManager.findRoomBySocketId(socket.id);
      const player = room?.getPlayerBySocketId(socket.id);
      if (!room || !player) return;

      player.setReady(data.ready);
      io.to(room.id).emit(SOCKET_EVENTS.ROOM_UPDATE, { room: room.toJSON() });

      if (canStartGame(room)) {
        logger.info(`All players ready in room ${room.code}`);
        io.to(room.id).emit(SOCKET_EVENTS.ALL_PLAYERS_READY);
      }
    } catch (error) {
      logger.error('Error handling player ready', error);
    }
  });

  socket.on(SOCKET_EVENTS.UPDATE_SETTINGS, (data: { levelMinutes?: number; startingChips?: number; smallBlind?: number; bigBlind?: number }) => {
    try {
      const room = roomManager.findRoomBySocketId(socket.id);
      if (!room) throw new Error('Room not found');
      const player = room.getPlayerBySocketId(socket.id);
      if (!player || player.id !== room.hostId) {
        throw new Error('Only the host can change settings');
      }
      if (room.status !== 'waiting') {
        throw new Error('Settings cannot change once the game has started');
      }
      if (data?.levelMinutes !== undefined) {
        room.config.levelMinutes = clampLevelMinutes(data.levelMinutes);
      }
      if (data?.startingChips !== undefined) {
        const startingChips = clampStartingChips(data.startingChips);
        room.config.startingChips = startingChips;
        room.players.forEach(p => { p.chips = startingChips; });
        // Auto blinds follow the stack; hand-picked blinds are kept (but never exceed the new stack)
        Object.assign(
          room.config,
          room.config.blindsCustom
            ? clampBlinds(room.config.smallBlind, room.config.bigBlind, startingChips)
            : blindsForStack(startingChips)
        );
      }
      if (data?.smallBlind !== undefined || data?.bigBlind !== undefined) {
        Object.assign(room.config, clampBlinds(
          data.smallBlind ?? room.config.smallBlind,
          data.bigBlind ?? room.config.bigBlind,
          room.config.startingChips
        ), { blindsCustom: true });
      }
      io.to(room.id).emit(SOCKET_EVENTS.ROOM_UPDATE, { room: room.toJSON() });
    } catch (error) {
      socket.emit(SOCKET_EVENTS.ROOM_ERROR, { message: errorMessage(error, 'Failed to update settings') });
    }
  });

  socket.on(SOCKET_EVENTS.REJOIN_ROOM, (data: { roomCode?: string; sessionToken?: string }) => {
    try {
      rejoinRoom(ctx, socket, data);
    } catch (error) {
      socket.emit(SOCKET_EVENTS.REJOIN_FAILED, { message: errorMessage(error, 'Failed to rejoin') });
    }
  });

  socket.on(SOCKET_EVENTS.DISCONNECT, () => {
    logger.info(`Client disconnected: ${socket.id}`);
    holdSeat(ctx, socket);
  });
}
