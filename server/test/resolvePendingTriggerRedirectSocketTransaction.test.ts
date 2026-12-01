import express from 'express';
import request from 'supertest';
import { games } from '../src/gameStore';
import { createPendingIdentity } from '../src/engine/gameTransaction';
import { registerSocketHandlers } from '../src/socket/handlers';
import * as executor from '../src/engine/executor';
import testHelpersRouter from '../src/routes/testHelpers';

type Broadcast = {
  room: string;
  event: string;
  payload: any;
  revision: number | undefined;
  committedEntry: boolean;
  committedState: any;
  pending: any;
};

class FakeIo {
  connectionHandler: ((socket: FakeSocket) => void) | null = null;
  broadcasts: Broadcast[] = [];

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
          room,
          event,
          payload: structuredClone(payload),
          revision: committed?.revision,
          committedEntry: !!committed,
          committedState: committed ? structuredClone(committed.state) : null,
          pending: structuredClone(committed?.pending),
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
  handlers = new Map<string, (...args: any[]) => void>();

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

const app = express();
app.use(express.json());
app.use('/api/game', testHelpersRouter);
const io = new FakeIo();
(app as any).set('io', io);
registerSocketHandlers(io as any);
const socket = io.connect(new FakeSocket());

const OWNER = 'REDIRECT_SOCKET_TX_OWNER';
const OPPONENT = 'REDIRECT_SOCKET_TX_OPPONENT';
const SOURCE = 'REDIRECT_SOCKET_TX_TRIGGER_SOURCE';
const ORIGINAL_TARGET = 'REDIRECT_SOCKET_TX_ORIGINAL_TARGET';
const REDIRECT_TARGET = 'REDIRECT_SOCKET_TX_REDIRECT_TARGET';

async function seedRedirectedTriggerPending(): Promise<string> {
  const state = {
    players: [
      { id: OWNER, deck: [], hand: [], discard: [], stable: [SOURCE], nursery: [], field: [], action_points: 1 },
      { id: OPPONENT, deck: [], hand: [], discard: [], stable: [ORIGINAL_TARGET, REDIRECT_TARGET], nursery: [], field: [], action_points: 1 },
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
      [ORIGINAL_TARGET]: { id: ORIGINAL_TARGET, type: 'basic_unicorn', effects: [] },
      [REDIRECT_TARGET]: { id: REDIRECT_TARGET, type: 'basic_unicorn', effects: [] },
    },
    turn: { currentPlayerId: OWNER, phase: 'action', has_drawn: true },
    deck: [],
    discard: [],
  };
  const created = await request(app).post('/api/game/test/create').send({ state });
  expect(created.status).toBe(200);
  const gameId = created.body.id as string;
  const live = games.get(gameId)!;
  live.pending = createPendingIdentity({
    kind: 'trigger_effect',
    trigger: 'on_opponent_play',
    actorId: OWNER,
    sourceCardId: SOURCE,
    effectIdx: 0,
    redirects: { toTargetId: REDIRECT_TARGET, by: OPPONENT, at: Date.now() },
  } as any, live.revision ?? 0);
  return gameId;
}

beforeEach(() => {
  for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
  games.clear();
  io.broadcasts = [];
});

afterEach(() => {
  for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
  games.clear();
  jest.restoreAllMocks();
});

test('socket resolve_pending rolls back after destroying the redirected trigger target', async () => {
  const gameId = await seedRedirectedTriggerPending();
  const live = games.get(gameId)!;
  live.pendingTimeout = setTimeout(() => undefined, 60_000);
  const before = {
    state: structuredClone(live.state),
    pending: structuredClone(live.pending),
    logs: structuredClone(live.logs),
    revision: live.revision,
    pendingTimeout: live.pendingTimeout,
  };
  io.broadcasts = [];

  const originalResolveEffect = executor.resolveEffect;
  let redirectedDestroyObserved: any = null;
  jest.spyOn(executor, 'resolveEffect').mockImplementation(async (ctx, actor, sourceCardId, effect) => {
    const result = await originalResolveEffect(ctx, actor, sourceCardId, effect);
    if (sourceCardId === SOURCE) {
      const opponent = ctx.state.players.find(player => player.id === OPPONENT)!;
      redirectedDestroyObserved = {
        redirectedTargetMoved: !opponent.stable.includes(REDIRECT_TARGET) && opponent.discard.includes(REDIRECT_TARGET),
        originalTargetUntouched: opponent.stable.includes(ORIGINAL_TARGET) && !opponent.discard.includes(ORIGINAL_TARGET),
      };
      throw new Error('injected socket failure after redirected target mutation');
    }
    return result;
  });
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

  const ack = await socket.trigger('resolve_pending', { gameId, playerId: OWNER });

  expect(redirectedDestroyObserved).toEqual({ redirectedTargetMoved: true, originalTargetUntouched: true });
  expect(ack).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
  expect(consoleError).toHaveBeenCalled();
  expect(games.get(gameId)).toBe(live);
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(live.pendingTimeout).toBe(before.pendingTimeout);
  expect(io.broadcasts).toEqual([]);
});

test('socket resolve_pending commits only the redirected trigger target and publishes after commit', async () => {
  const gameId = await seedRedirectedTriggerPending();
  const live = games.get(gameId)!;
  const before = {
    state: structuredClone(live.state),
    pending: structuredClone(live.pending),
    logs: structuredClone(live.logs),
    revision: live.revision,
    pendingTimeout: live.pendingTimeout,
  };
  io.broadcasts = [];

  const originalResolveEffect = executor.resolveEffect;
  let mutationSnapshot: any = null;
  jest.spyOn(executor, 'resolveEffect').mockImplementation(async (ctx, actor, sourceCardId, effect) => {
    const result = await originalResolveEffect(ctx, actor, sourceCardId, effect);
    if (sourceCardId === SOURCE) {
      const opponent = ctx.state.players.find(player => player.id === OPPONENT)!;
      mutationSnapshot = {
        redirectedStable: [...opponent.stable],
        redirectedDiscard: [...opponent.discard],
        sameLiveEntry: games.get(gameId) === live,
        liveStateUnchanged: JSON.stringify(live.state) === JSON.stringify(before.state),
        livePendingUnchanged: JSON.stringify(live.pending) === JSON.stringify(before.pending),
        liveLogsUnchanged: JSON.stringify(live.logs) === JSON.stringify(before.logs),
        liveRevisionUnchanged: live.revision === before.revision,
        liveTimerUnchanged: live.pendingTimeout === before.pendingTimeout,
        broadcasts: structuredClone(io.broadcasts),
      };
    }
    return result;
  });

  const ack = await socket.trigger('resolve_pending', { gameId, playerId: OWNER });

  expect(mutationSnapshot).toEqual({
    redirectedStable: [ORIGINAL_TARGET],
    redirectedDiscard: [REDIRECT_TARGET],
    sameLiveEntry: true,
    liveStateUnchanged: true,
    livePendingUnchanged: true,
    liveLogsUnchanged: true,
    liveRevisionUnchanged: true,
    liveTimerUnchanged: true,
    broadcasts: [],
  });
  expect(ack).toMatchObject({ ok: true, pending: null });

  const committed = games.get(gameId)!;
  expect(committed).not.toBe(live);
  expect(ack.state).toEqual(committed.state);
  expect(ack.logs).toEqual(committed.logs.slice(-100));
  const opponent = committed.state.players.find(player => player.id === OPPONENT)!;
  expect(opponent.stable).toEqual([ORIGINAL_TARGET]);
  expect(opponent.discard).toEqual([REDIRECT_TARGET]);
  expect(committed.pending).toBeNull();
  expect(committed.revision).toBe((before.revision ?? 0) + 1);

  expect(io.broadcasts.map(({ event }) => event)).toEqual(['state_update', 'pending_update', 'logs_update']);
  expect(io.broadcasts.every(({ room, revision, committedEntry, committedState, pending }) =>
    room === `game:${gameId}`
      && revision === committed.revision
      && committedEntry
      && JSON.stringify(committedState) === JSON.stringify(committed.state)
      && pending === null)).toBe(true);
  expect(io.broadcasts[0].payload).toEqual(committed.state);
  expect(io.broadcasts[1].payload).toBeNull();
  expect(io.broadcasts[2].payload).toEqual(committed.logs.slice(-100));
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(live.pendingTimeout).toBe(before.pendingTimeout);
});
