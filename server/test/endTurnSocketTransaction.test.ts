import { EventBus } from '../src/engine/events';
import * as executor from '../src/engine/executor';
import { GameEntry, games } from '../src/gameStore';
import * as gameService from '../src/gameService';
import { registerSocketHandlers } from '../src/socket/handlers';
import { gameState, player } from './helpers/state';

type Broadcast = {
  event: string;
  payload: any;
  committed: boolean;
  revision: number | undefined;
};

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
        const live = games.get(gameId);
        this.broadcasts.push({
          event,
          payload: structuredClone(payload),
          committed: !!live && live !== entriesById.get(gameId),
          revision: live?.revision,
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

function makeEntry(withEndEffect = false): GameEntry {
  return {
    state: gameState({
      players: [
        player({ id: 'active', hand: ['held-card'], stable: withEndEffect ? ['end-effect-card'] : [] }),
        player({ id: 'other', hand: ['other-card'] }),
      ],
      cards: withEndEffect ? {
        'end-effect-card': {
          id: 'end-effect-card',
          effects: [{ trigger: 'on_turn_end', actions: [{ kind: 'discard', targets: { scope: 'self', zone: 'hand', quantity: { value: 1 } } }] }],
        },
      } : {},
      turn: { currentPlayerId: 'active', phase: 'action', has_drawn: true },
      deck: ['deck-card'],
      discard: [],
    }),
    bus: new EventBus(),
    logs: [{ t: 1, type: 'debug', details: { marker: 'before' } }],
    pending: null,
    revision: 4,
  };
}

function installEntry(gameId: string, entry: GameEntry): void {
  entriesById.set(gameId, entry);
  games.set(gameId, entry);
}

function committedBroadcasts(gameId: string) {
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

test('socket end_turn commits the turn pass before ordered state and log broadcasts', async () => {
  const gameId = 'socket-end-turn-commit';
  const live = makeEntry();
  installEntry(gameId, live);

  const ack = await socket.trigger('end_turn', { gameId, playerId: 'active' });

  const committed = games.get(gameId)!;
  expect(ack).toMatchObject({ ok: true, state: committed.state });
  expect(committed).not.toBe(live);
  expect(committed.revision).toBe(5);
  expect(committed.state.turn.currentPlayerId).toBe('other');
  expect(committed.state.turn.phase).toBe('begin_turn');
  expect(committed.logs.at(-1)).toMatchObject({ type: 'end', playerId: 'active' });
  expect(committedBroadcasts(gameId)).toEqual([
    { event: 'state_update', committed: true, revision: 5 },
    { event: 'logs_update', committed: true, revision: 5 },
  ]);
});

test('socket end_turn commits hand-limit pending and installs its timer before publication', async () => {
  const gameId = 'socket-end-turn-hand-limit';
  const live = makeEntry();
  live.state.players[0].hand = Array.from({ length: 8 }, (_, index) => `card-${index}`);
  installEntry(gameId, live);
  const timerState: Array<{ committed: boolean; revision: number | undefined }> = [];
  const originalSetTimeout = global.setTimeout;
  jest.spyOn(global, 'setTimeout').mockImplementation(((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
    if (delay === 5000) timerState.push({ committed: games.get(gameId) !== live, revision: games.get(gameId)?.revision });
    return originalSetTimeout(callback, delay, ...args);
  }) as any);

  const ack = await socket.trigger('end_turn', { gameId, playerId: 'active' });

  const committed = games.get(gameId)!;
  expect(committed).not.toBe(live);
  expect(committed.revision).toBe(5);
  expect(committed.pending).toMatchObject({ kind: 'await_choice', purpose: 'hand_limit', actorId: 'active' });
  expect(committed.pendingTimeout).toBeDefined();
  expect(ack).toMatchObject({ ok: true, pending: committed.pending, state: committed.state });
  expect(timerState).toHaveLength(1);
  expect(timerState[0]).toEqual({ committed: true, revision: 5 });
  expect(committedBroadcasts(gameId)).toEqual([
    { event: 'pending_update', committed: true, revision: 5 },
    { event: 'logs_update', committed: true, revision: 5 },
  ]);
});

test('socket end_turn rolls back after a real on_turn_end discard mutation fails', async () => {
  const gameId = 'socket-end-turn-rollback';
  const live = makeEntry(true);
  live.pendingTimeout = setTimeout(() => undefined, 60_000);
  installEntry(gameId, live);
  const before = {
    state: structuredClone(live.state),
    pending: structuredClone(live.pending),
    logs: structuredClone(live.logs),
    revision: live.revision,
    timer: live.pendingTimeout,
  };
  const originalResolveEffect = executor.resolveEffect;
  let mutationObserved = false;
  jest.spyOn(executor, 'resolveEffect').mockImplementation(async (ctx, actor, cardId, effect) => {
    const result = await originalResolveEffect(ctx, actor, cardId, effect);
    mutationObserved = ctx.state.players[0].hand.length === 0
      && ctx.state.players[0].discard.includes('held-card');
    if (mutationObserved) throw new Error('injected failure after socket end-turn discard mutation');
    return result;
  });

  const ack = await socket.trigger('end_turn', { gameId, playerId: 'active' });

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

test.each([
  ['wrong actor', (entry: GameEntry) => undefined, 'other', 'NOT_YOUR_TURN'],
  ['finished game', (entry: GameEntry) => { (entry.state as any).winnerId = 'active'; }, 'active', 'WRONG_PHASE'],
])('socket end_turn refuses %s without mutating or publishing', async (_label, prepare, actorId, expectedCode) => {
  const gameId = `socket-end-turn-refusal-${String(actorId)}`;
  const live = makeEntry();
  (prepare as (entry: GameEntry) => void)(live);
  installEntry(gameId, live);
  const before = {
    state: structuredClone(live.state),
    pending: structuredClone(live.pending),
    logs: structuredClone(live.logs),
    revision: live.revision,
  };

  const ack = await socket.trigger('end_turn', { gameId, playerId: actorId });

  expect(ack).toMatchObject({ ok: false, code: expectedCode });
  if (_label === 'finished game') expect(ack).toMatchObject({ extra: { gameOver: true, winnerId: 'active' } });
  expect(games.get(gameId)).toBe(live);
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(io.broadcasts).toEqual([]);
});
