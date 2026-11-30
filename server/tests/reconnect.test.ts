import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import { AddressInfo } from 'net';
import { Server } from 'socket.io';
import { io as connect, Socket as ClientSocket } from 'socket.io-client';
import { SocketManager } from '../src/services/SocketManager';
import { SOCKET_EVENTS } from '../../shared/constants/socketEvents';
import { GAME_CONFIG } from '../../shared/constants/gameConfig';

// End-to-end over real sockets: a dropped player keeps their seat and reclaims it with their session token

let httpServer: HttpServer;
let ioServer: Server;
let manager: SocketManager;
let url: string;
const clients: ClientSocket[] = [];

function client(): Promise<ClientSocket> {
  const socket = connect(url, { transports: ['websocket'], reconnection: false, forceNew: true });
  clients.push(socket);
  return new Promise(resolve => socket.on('connect', () => resolve(socket)));
}

function next<T = any>(socket: ClientSocket, event: string): Promise<T> {
  return new Promise(resolve => socket.once(event, resolve));
}

// Resolves on the first `event` whose payload satisfies `match`
function until<T = any>(socket: ClientSocket, event: string, match: (data: T) => boolean): Promise<T> {
  return new Promise(resolve => {
    const handler = (data: T) => {
      if (match(data)) {
        socket.off(event, handler);
        resolve(data);
      }
    };
    socket.on(event, handler);
  });
}

async function roomWithTwo() {
  const host = await client();
  const created = next(host, SOCKET_EVENTS.ROOM_CREATED);
  host.emit(SOCKET_EVENTS.CREATE_ROOM, { playerName: 'Host', buyIn: 1000, levelMinutes: 10 });
  const hostSeat = await created;

  const guest = await client();
  const joined = next(guest, SOCKET_EVENTS.ROOM_JOINED);
  guest.emit(SOCKET_EVENTS.JOIN_ROOM, { roomCode: hostSeat.roomCode, playerName: 'Guest' });
  const guestSeat = await joined;
  return { host, hostSeat, guest, guestSeat };
}

async function startGame(host: ClientSocket, guest: ClientSocket) {
  const started = next(guest, SOCKET_EVENTS.GAME_STARTED);
  host.emit(SOCKET_EVENTS.START_GAME);
  return started;
}

beforeEach(async () => {
  httpServer = createServer();
  ioServer = new Server(httpServer);
  manager = new SocketManager(ioServer);
  manager.initialize();
  await new Promise<void>(resolve => httpServer.listen(0, resolve));
  url = `http://localhost:${(httpServer.address() as AddressInfo).port}`;
});

afterEach(async () => {
  vi.useRealTimers();
  clients.splice(0).forEach(c => c.disconnect());
  manager.shutdown();
  await new Promise(resolve => ioServer.close(() => resolve(undefined)));
});

describe('rejoining after a dropped connection', () => {
  it('hands each player a private session token', async () => {
    const { hostSeat, guestSeat } = await roomWithTwo();
    expect(hostSeat.sessionToken).toBeTruthy();
    expect(guestSeat.sessionToken).toBeTruthy();
    expect(hostSeat.sessionToken).not.toBe(guestSeat.sessionToken);
    // Tokens never travel to other players
    expect(JSON.stringify(guestSeat.players)).not.toContain(hostSeat.sessionToken);
  });

  it('holds a dropped lobby seat and shows it as offline', async () => {
    const { host, guest, guestSeat } = await roomWithTwo();
    const update = until<any>(host, SOCKET_EVENTS.ROOM_UPDATE, d => d.room.players.some((p: any) => p.isOffline));
    guest.disconnect();
    const { room } = await update;
    expect(room.players).toHaveLength(2);
    expect(room.players.find((p: any) => p.id === guestSeat.playerId).isOffline).toBe(true);
  });

  it('puts a dropped player back in their seat mid-game, with their hole cards', async () => {
    const { host, guest, guestSeat } = await roomWithTwo();
    const started = await startGame(host, guest);
    const myCards = started.gameState.players.find((p: any) => p.id === guestSeat.playerId).cards;
    expect(myCards).toHaveLength(2);

    const sawOffline = until<any>(host, SOCKET_EVENTS.GAME_UPDATE,
      d => d.gameState.players.some((p: any) => p.id === guestSeat.playerId && p.isOffline));
    guest.disconnect();
    await sawOffline;

    const back = await client();
    const rejoined = next<any>(back, SOCKET_EVENTS.REJOINED);
    const sawOnline = until<any>(host, SOCKET_EVENTS.GAME_UPDATE,
      d => d.gameState.players.some((p: any) => p.id === guestSeat.playerId && !p.isOffline));
    back.emit(SOCKET_EVENTS.REJOIN_ROOM, { roomCode: guestSeat.roomCode, sessionToken: guestSeat.sessionToken });
    const data = await rejoined;

    expect(data.playerId).toBe(guestSeat.playerId);
    expect(data.status).toBe('playing');
    const me = data.gameState.players.find((p: any) => p.id === guestSeat.playerId);
    expect(me.cards).toEqual(myCards);
    expect(me.isOffline).toBe(false);
    expect(me.isSittingOut).toBeFalsy();
    await sawOnline;

    // The new socket can act for the seat
    const state = data.gameState;
    if (state.players[state.currentPlayerIndex].id === guestSeat.playerId) {
      const acted = next<any>(back, SOCKET_EVENTS.GAME_UPDATE);
      back.emit(SOCKET_EVENTS.PLAYER_ACTION, { action: 'fold' });
      const after = await acted;
      expect(after.gameState.players.find((p: any) => p.id === guestSeat.playerId).isFolded).toBe(true);
    }
  });

  it('rejects an unknown token', async () => {
    const { guestSeat } = await roomWithTwo();
    const stranger = await client();
    const failed = next<any>(stranger, SOCKET_EVENTS.REJOIN_FAILED);
    stranger.emit(SOCKET_EVENTS.REJOIN_ROOM, { roomCode: guestSeat.roomCode, sessionToken: 'not-a-token' });
    expect((await failed).message).toMatch(/no longer available/);
  });

  it('retires the old tab when the seat is opened in another one', async () => {
    const { guest, guestSeat, host } = await roomWithTwo();
    const second = await client();
    const replaced = next<any>(guest, SOCKET_EVENTS.SESSION_REPLACED);
    const rejoined = next<any>(second, SOCKET_EVENTS.REJOINED);
    second.emit(SOCKET_EVENTS.REJOIN_ROOM, { roomCode: guestSeat.roomCode, sessionToken: guestSeat.sessionToken });
    await Promise.all([replaced, rejoined]);

    // The old tab's disconnect must not mark the seat offline
    const update = until<any>(host, SOCKET_EVENTS.ROOM_UPDATE,
      d => d.room.players.some((p: any) => p.id === guestSeat.playerId && p.isReady));
    second.emit(SOCKET_EVENTS.PLAYER_READY, { ready: true });
    const { room } = await update;
    const seat = room.players.find((p: any) => p.id === guestSeat.playerId);
    expect(seat.isOffline).toBe(false);
  });

  it('frees the seat for good when the player does not return in time', async () => {
    const { host, guest, guestSeat } = await roomWithTwo();
    await startGame(host, guest);
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });

    const sawOffline = until<any>(host, SOCKET_EVENTS.GAME_UPDATE,
      d => d.gameState.players.some((p: any) => p.id === guestSeat.playerId && p.isOffline));
    guest.disconnect();
    await sawOffline;

    const left = next<any>(host, SOCKET_EVENTS.PLAYER_LEFT);
    vi.advanceTimersByTime(GAME_CONFIG.RECONNECT_GRACE_MS + 1);
    expect((await left).playerId).toBe(guestSeat.playerId);

    const late = await client();
    const failed = next<any>(late, SOCKET_EVENTS.REJOIN_FAILED);
    late.emit(SOCKET_EVENTS.REJOIN_ROOM, { roomCode: guestSeat.roomCode, sessionToken: guestSeat.sessionToken });
    await failed;
  });

  it('frees the seat right away when the player leaves on purpose', async () => {
    const { host, guest, guestSeat } = await roomWithTwo();
    const left = next<any>(host, SOCKET_EVENTS.PLAYER_LEFT);
    guest.emit(SOCKET_EVENTS.LEAVE_ROOM);
    expect((await left).playerId).toBe(guestSeat.playerId);
  });
});
