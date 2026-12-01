import { EventBus } from '../src/engine/events';
import * as gameService from '../src/gameService';
import { GameEntry, games } from '../src/gameStore';
import { registerSocketHandlers } from '../src/socket/handlers';
import { gameState, player } from './helpers/state';

class FakeIo {
  private connectionHandler: ((socket: FakeSocket) => void) | null = null;
  broadcasts: Array<{ event: string; payload: any; committed: boolean; revision?: number }> = [];

  on(event: string, handler: (socket: FakeSocket) => void) {
    if (event === 'connection') this.connectionHandler = handler;
    return this;
  }

  to(room: string) {
    return {
      emit: (event: string, payload: any) => {
        const gameId = room.slice('game:'.length);
        const committed = games.get(gameId);
        this.broadcasts.push({
          event,
          payload: structuredClone(payload),
          committed: committed !== entriesById.get(gameId),
          revision: committed?.revision,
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

const OWNER = 'redirect-owner';
const REACTOR = 'redirect-reactor';
const SOURCE = 'redirect-source';
const ORIGINAL_TARGET = 'redirect-original-target';
const NEW_TARGET = 'redirect-new-target';
const REDIRECT_CARD = 'redirect-instant';
const entriesById = new Map<string, GameEntry>();
const io = new FakeIo();
registerSocketHandlers(io as any);
const socket = io.connect(new FakeSocket());

function makeEntry(): GameEntry {
  return {
    state: gameState({
      players: [
        player({ id: OWNER, stable: [SOURCE] }),
        player({ id: REACTOR, hand: [REDIRECT_CARD], stable: [ORIGINAL_TARGET, NEW_TARGET] }),
      ],
      cards: {
        [SOURCE]: {
          id: SOURCE,
          type: 'upgrade',
          effects: [{ trigger: 'on_opponent_play', actions: [{
            kind: 'destroy',
            targets: { scope: 'opponent', zone: 'stable', quantity: { value: 1 }, filters: { card_group: 'any' } },
          }] }],
        },
        [REDIRECT_CARD]: { id: REDIRECT_CARD, type: 'instant', instant_subtype: 'redirect', effects: [] },
        [ORIGINAL_TARGET]: { id: ORIGINAL_TARGET, type: 'basic_unicorn', effects: [] },
        [NEW_TARGET]: { id: NEW_TARGET, type: 'basic_unicorn', effects: [] },
      },
      turn: { currentPlayerId: OWNER, phase: 'action', has_drawn: true },
      deck: [],
      discard: [],
    }),
    bus: new EventBus(),
    logs: [{ t: 1, type: 'debug', details: { marker: 'before' } }],
    pending: {
      kind: 'trigger_effect', trigger: 'on_opponent_play', actorId: OWNER,
      sourceCardId: SOURCE, effectIdx: 0, expiresAt: Date.now() + 60_000,
    } as any,
    revision: 51,
  };
}

function installEntry(gameId: string, entry: GameEntry): void {
  entriesById.set(gameId, entry);
  games.set(gameId, entry);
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

test('socket redirect commits card/pending changes and broadcasts only after transaction commit', async () => {
  const gameId = 'socket-redirect-commit';
  const live = makeEntry();
  live.pendingTimeout = setTimeout(() => undefined, 60_000);
  installEntry(gameId, live);

  const ack = await socket.trigger('react', {
    gameId, playerId: REACTOR, kind: 'redirect', instantCardId: REDIRECT_CARD, toTargetId: NEW_TARGET,
  });

  const committed = games.get(gameId)!;
  expect(ack).toMatchObject({ ok: true, state: committed.state, pending: committed.pending, logs: committed.logs });
  expect(committed).not.toBe(live);
  expect(committed.revision).toBe(52);
  expect(committed.state.players[1].hand).toEqual([]);
  expect(committed.state.players[1].discard).toContain(REDIRECT_CARD);
  expect(committed.pending).toMatchObject({ redirects: { toTargetId: NEW_TARGET, by: REACTOR }, revision: 52 });
  expect(committed.logs.at(-1)).toMatchObject({ type: 'react', playerId: REACTOR, details: { kind: 'redirect', toTargetId: NEW_TARGET, instantCardId: REDIRECT_CARD } });
  expect(io.broadcasts.map(({ event, committed: publishedCommitted, revision }) => ({ event, committed: publishedCommitted, revision }))).toEqual([
    { event: 'state_update', committed: true, revision: 52 },
    { event: 'pending_update', committed: true, revision: 52 },
    { event: 'logs_update', committed: true, revision: 52 },
  ]);
  expect(io.broadcasts[0].payload).toEqual(committed.state);
  expect(io.broadcasts[1].payload).toEqual(committed.pending);
  expect(io.broadcasts[2].payload).toEqual(committed.logs.slice(-100));
  expect(live.state.players[1].hand).toEqual([REDIRECT_CARD]);
  expect(live.pending).not.toHaveProperty('redirects');
  expect(live.revision).toBe(51);
  expect(committed.pendingTimeout).toBeDefined();
});

test('socket redirect rolls back real working-copy mutation and never publishes or changes live timer', async () => {
  const gameId = 'socket-redirect-rollback';
  const live = makeEntry();
  live.pendingTimeout = setTimeout(() => undefined, 60_000);
  installEntry(gameId, live);
  const before = {
    state: structuredClone(live.state), pending: structuredClone(live.pending),
    logs: structuredClone(live.logs), revision: live.revision, timer: live.pendingTimeout,
  };
  const original = gameService.reactRedirect as (...args: any[]) => Promise<any>;
  let mutationObserved = false;
  jest.spyOn(gameService as any, 'reactRedirect').mockImplementation(async (...args: any[]) => {
    const [gameIdArg, bodyArg, ioArg, transaction] = args;
    const result = await original(gameIdArg, bodyArg, ioArg, transaction);
    const working = transaction?.entry;
    mutationObserved = working?.state.players[1].hand.length === 0
      && working.state.players[1].discard.includes(REDIRECT_CARD)
      && (working.pending as any)?.redirects?.toTargetId === NEW_TARGET
      && working.logs.some((log: any) => log.type === 'react');
    if (mutationObserved) throw new Error('injected failure after socket redirect mutation');
    return result;
  });

  const ack = await socket.trigger('react', {
    gameId, playerId: REACTOR, kind: 'redirect', instantCardId: REDIRECT_CARD, toTargetId: NEW_TARGET,
  });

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

test('socket redirect refusal leaves live entry unchanged and does not publish', async () => {
  const gameId = 'socket-redirect-refusal';
  const live = makeEntry();
  live.pending = null;
  installEntry(gameId, live);
  const before = {
    state: structuredClone(live.state), pending: structuredClone(live.pending),
    logs: structuredClone(live.logs), revision: live.revision,
  };

  const ack = await socket.trigger('react', {
    gameId, playerId: REACTOR, kind: 'redirect', instantCardId: REDIRECT_CARD, toTargetId: NEW_TARGET,
  });

  expect(ack).toMatchObject({ ok: false, code: 'BAD_REQUEST', message: 'No pending action' });
  expect(games.get(gameId)).toBe(live);
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(io.broadcasts).toEqual([]);
});
