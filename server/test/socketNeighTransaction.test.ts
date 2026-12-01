import { EventBus } from '../src/engine/events';
import * as gameService from '../src/gameService';
import { GameEntry, games } from '../src/gameStore';
import { registerSocketHandlers } from '../src/socket/handlers';
import { gameState, player } from './helpers/state';

type Broadcast = { event: string; payload: any; committed: boolean; revision: number | undefined };

class FakeIo {
  private connectionHandler: ((socket: FakeSocket) => void) | null = null;
  broadcasts: Broadcast[] = [];

  on(event: string, handler: (socket: FakeSocket) => void) {
    if (event === 'connection') this.connectionHandler = handler;
    return this;
  }

  to(room: string) {
    return {
      emit: (event: string, payload: any) => {
        const gameId = room.slice('game:'.length);
        this.broadcasts.push({
          event,
          payload: structuredClone(payload),
          committed: games.get(gameId) !== entriesById.get(gameId),
          revision: games.get(gameId)?.revision,
        });
      },
    };
  }

  connect(socket: FakeSocket) {
    if (!this.connectionHandler) throw new Error('Socket handlers were not registered');
    this.connectionHandler(socket);
    return socket;
  }
}

class FakeSocket {
  private handlers = new Map<string, (...args: any[]) => void>();

  on(event: string, handler: (...args: any[]) => void) {
    this.handlers.set(event, handler);
    return this;
  }

  join() { return this; }
  leave() { return this; }
  emit() { return this; }
  to() { return { emit: () => undefined }; }

  trigger(event: string, payload: any): Promise<any> {
    const handler = this.handlers.get(event);
    if (!handler) return Promise.reject(new Error(`Socket handler not registered: ${event}`));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Socket ack timed out: ${event}`)), 2000);
      try {
        handler(payload, (ack: any) => {
          clearTimeout(timer);
          resolve(ack);
        });
      } catch (error) {
        clearTimeout(timer);
        reject(error);
      }
    });
  }
}

const entriesById = new Map<string, GameEntry>();
const io = new FakeIo();
registerSocketHandlers(io as any);
const socket = io.connect(new FakeSocket());

function makeEntry(): GameEntry {
  return {
    state: gameState({
      players: [
        player({ id: 'active', hand: [] }),
        player({ id: 'reactor', hand: ['neigh-card'] }),
      ],
      cards: {
        'play-card': { id: 'play-card', name: 'Play', type: 'basic_unicorn', effects: [] },
        'neigh-card': { id: 'neigh-card', name: 'Neigh', type: 'instant', instant_subtype: 'neigh', effects: [] },
      },
      turn: { currentPlayerId: 'active', phase: 'action', has_drawn: true },
      deck: [],
      discard: [],
    }),
    bus: new EventBus(),
    logs: [{ t: 1, type: 'debug', details: { marker: 'before' } }],
    pending: { kind: 'play', actorId: 'active', cardId: 'play-card', expiresAt: Date.now() + 60_000 } as any,
    revision: 31,
  };
}

function installEntry(gameId: string, entry: GameEntry): void {
  entriesById.set(gameId, entry);
  games.set(gameId, entry);
}

function publicationSummary() {
  return io.broadcasts.map(({ event, committed, revision }) => ({ event, committed, revision }));
}

beforeEach(() => {
  for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
  games.clear();
  entriesById.clear();
  io.broadcasts = [];
});

afterEach(() => {
  for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
  games.clear();
  entriesById.clear();
  jest.restoreAllMocks();
});

test('socket neigh commits mutation and publishes only after revisioned commit', async () => {
  const gameId = 'socket-neigh-commit';
  const live = makeEntry();
  live.pendingTimeout = setTimeout(() => undefined, 60_000);
  installEntry(gameId, live);

  const ack = await socket.trigger('react', { gameId, playerId: 'reactor', kind: 'neigh', instantCardId: 'neigh-card' });

  const committed = games.get(gameId)!;
  expect(ack).toMatchObject({ ok: true, state: committed.state, pending: committed.pending, logs: committed.logs });
  expect(committed).not.toBe(live);
  expect(committed.revision).toBe(32);
  expect(committed.state.players[1].hand).toEqual([]);
  expect(committed.state.players[1].discard).toContain('neigh-card');
  expect(committed.pending).toMatchObject({ cancelLevel: 1, lastCancelBy: 'reactor', lastCancelCardId: 'neigh-card', revision: 32 });
  expect(committed.logs.at(-1)).toMatchObject({ type: 'react', playerId: 'reactor', details: { kind: 'neigh', cancelLevel: 1, instantCardId: 'neigh-card' } });
  expect(publicationSummary()).toEqual([
    { event: 'state_update', committed: true, revision: 32 },
    { event: 'pending_update', committed: true, revision: 32 },
    { event: 'logs_update', committed: true, revision: 32 },
  ]);
  expect(io.broadcasts[0].payload).toEqual(committed.state);
  expect(io.broadcasts[1].payload).toEqual(committed.pending);
  expect(io.broadcasts[2].payload).toEqual(committed.logs.slice(-100));
  expect(live.state.players[1].hand).toEqual(['neigh-card']);
  expect(live.pending).toEqual({ kind: 'play', actorId: 'active', cardId: 'play-card', expiresAt: expect.any(Number) });
  expect(live.logs).toHaveLength(1);
  expect(live.revision).toBe(31);
  expect(committed.pendingTimeout).toBeDefined();
});

test('socket neigh rolls back after real working-copy mutation throws', async () => {
  const gameId = 'socket-neigh-rollback';
  const live = makeEntry();
  live.pendingTimeout = setTimeout(() => undefined, 60_000);
  installEntry(gameId, live);
  const before = {
    state: structuredClone(live.state), pending: structuredClone(live.pending),
    logs: structuredClone(live.logs), revision: live.revision, timer: live.pendingTimeout,
  };
  const originalReactNeigh = gameService.reactNeigh;
  let mutationObserved = false;
  jest.spyOn(gameService, 'reactNeigh').mockImplementation(async (gameIdArg, bodyArg, ioArg, transaction) => {
    const result = await originalReactNeigh(gameIdArg, bodyArg, ioArg, transaction);
    const workingEntry = transaction?.entry;
    mutationObserved = workingEntry?.state.players[1].hand.length === 0
      && workingEntry.state.players[1].discard.includes('neigh-card')
      && (workingEntry.pending as any)?.cancelLevel === 1
      && workingEntry.logs.some(log => log.type === 'react');
    if (mutationObserved) throw new Error('injected failure after socket neigh mutation');
    return result;
  });

  const ack = await socket.trigger('react', { gameId, playerId: 'reactor', kind: 'neigh', instantCardId: 'neigh-card' });

  expect(mutationObserved).toBe(true);
  expect(ack).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
  expect(games.get(gameId)).toBe(live);
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(live.pendingTimeout).toBe(before.timer);
  expect(io.broadcasts).toEqual([]);
});

test('socket neigh rejection does not commit or publish', async () => {
  const gameId = 'socket-neigh-refusal';
  const live = makeEntry();
  live.pending = null;
  installEntry(gameId, live);
  const before = {
    state: structuredClone(live.state), pending: structuredClone(live.pending),
    logs: structuredClone(live.logs), revision: live.revision,
  };

  const ack = await socket.trigger('react', { gameId, playerId: 'reactor', kind: 'neigh', instantCardId: 'neigh-card' });

  expect(ack).toMatchObject({ ok: false, code: 'BAD_REQUEST', message: 'No pending action' });
  expect(games.get(gameId)).toBe(live);
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(io.broadcasts).toEqual([]);
});
