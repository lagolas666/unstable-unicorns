import express from 'express';
import request from 'supertest';
import { games } from '../src/gameStore';
import { registerSocketHandlers } from '../src/socket/handlers';
import * as executor from '../src/engine/executor';
import gameRouter from '../src/routes/game';
import testHelpersRouter from '../src/routes/testHelpers';

type Broadcast = {
  room: string;
  event: string;
  payload: any;
  revision: number | undefined;
  committedEntry: boolean;
  deferredDraw: any;
};

class FakeIo {
  public connectionHandler: ((socket: FakeSocket) => void) | null = null;
  public broadcasts: Broadcast[] = [];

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
          committedEntry: !!committed && committed.pending === null,
          deferredDraw: structuredClone((committed as any)?.deferredDraw),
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
  public handlers = new Map<string, (...args: any[]) => void>();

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
app.use('/api/game', gameRouter);
const io = new FakeIo();
(app as any).set('io', io);
registerSocketHandlers(io as any);
const socket = io.connect(new FakeSocket());

const ACTOR = 'DEFERRED_CANCEL_SOCKET_ACTOR';
const OWNER = 'DEFERRED_CANCEL_SOCKET_OWNER';
const WATCHER = 'DEFERRED_CANCEL_SOCKET_WATCHER';
const EXPECTED_DRAW = 'DEFERRED_CANCEL_SOCKET_EXPECTED_DRAW';

async function openOptionalDeferredDrawCancel(): Promise<string> {
  const state = {
    players: [
      { id: ACTOR, deck: [], hand: [], discard: [], stable: [], nursery: [], field: [], action_points: 1 },
      { id: OWNER, deck: [], hand: [], discard: [], stable: [WATCHER], nursery: [], field: [], action_points: 1 },
    ],
    cards: {
      [WATCHER]: {
        id: WATCHER,
        type: 'upgrade',
        effects: [{
          trigger: 'on_opponent_would_draw',
          optional: true,
          actions: [{ kind: 'cancel', targets: { scope: 'stack' } }],
        }],
      },
      [EXPECTED_DRAW]: { id: EXPECTED_DRAW, type: 'basic_unicorn', effects: [] },
    },
    turn: { currentPlayerId: ACTOR, phase: 'begin_turn', has_drawn: false },
    deck: [EXPECTED_DRAW],
    discard: [],
  };

  const created = await request(app).post('/api/game/test/create').send({ state });
  expect(created.status).toBe(200);
  const gameId = created.body.id as string;
  const opened = await socket.trigger('draw_card', { gameId, playerId: ACTOR });

  expect(opened).toMatchObject({ ok: true });
  const live = games.get(gameId)!;
  expect(live.pending).toMatchObject({
    kind: 'trigger_effect',
    trigger: 'on_opponent_would_draw',
    optional: true,
    actorId: OWNER,
    sourceCardId: WATCHER,
  });
  expect((live as any).deferredDraw).toMatchObject({ playerId: ACTOR, canceled: false });
  expect(live.state.deck).toEqual([EXPECTED_DRAW]);
  return gameId;
}

function snapshot(live: any) {
  return {
    state: structuredClone(live.state),
    pending: structuredClone(live.pending),
    deferredDraw: structuredClone(live.deferredDraw),
    logs: structuredClone(live.logs),
    revision: live.revision,
    pendingTimeout: live.pendingTimeout,
  };
}

function expectCommittedBroadcasts(gameId: string, committed: any) {
  expect(io.broadcasts.map(({ event }) => event)).toEqual(['state_update', 'pending_update', 'logs_update']);
  expect(io.broadcasts.every(({ room }) => room === `game:${gameId}`)).toBe(true);
  expect(io.broadcasts.every(({ revision, committedEntry }) => revision === committed.revision && committedEntry)).toBe(true);
  expect(io.broadcasts.every(({ deferredDraw }) => deferredDraw === undefined)).toBe(true);
  expect(io.broadcasts[0].payload).toEqual(committed.state);
  expect(io.broadcasts[1].payload).toBeNull();
  expect(io.broadcasts[2].payload).toEqual(committed.logs.slice(-100));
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

test('socket optional deferred draw cancel rolls back after canceled is set on the working entry', async () => {
  const gameId = await openOptionalDeferredDrawCancel();
  const live = games.get(gameId)!;
  const before = snapshot(live);
  io.broadcasts = [];

  const originalResolveEffect = executor.resolveEffect;
  let canceledMutationObserved = false;
  jest.spyOn(executor, 'resolveEffect').mockImplementation(async (ctx, actor, sourceCardId, effect) => {
    if (sourceCardId === WATCHER) {
      canceledMutationObserved = (ctx.entry as any)?.deferredDraw?.canceled === true;
      if (canceledMutationObserved) throw new Error('injected socket failure after deferredDraw cancel mutation');
    }
    return originalResolveEffect(ctx, actor, sourceCardId, effect);
  });
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

  const ack = await socket.trigger('resolve_pending', { gameId, playerId: OWNER, confirm: true });

  expect(canceledMutationObserved).toBe(true);
  expect(ack).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
  expect(consoleError).toHaveBeenCalled();
  expect(games.get(gameId)).toBe(live);
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect((live as any).deferredDraw).toEqual(before.deferredDraw);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(live.pendingTimeout).toBe(before.pendingTimeout);
  expect(io.broadcasts).toEqual([]);
});

test('socket optional deferred draw cancel commits cancellation and publishes only after deferred draw cleanup', async () => {
  const gameId = await openOptionalDeferredDrawCancel();
  const live = games.get(gameId)!;
  const before = snapshot(live);
  io.broadcasts = [];

  let cancelSnapshot: any = null;
  const originalResolveEffect = executor.resolveEffect;
  const resolveSpy = jest.spyOn(executor, 'resolveEffect').mockImplementation(async (ctx, actor, sourceCardId, effect) => {
    if (sourceCardId === WATCHER) {
      const workingEntry = ctx.entry as any;
      const workingActor = ctx.state.players.find(player => player.id === ACTOR)!;
      cancelSnapshot = {
        canceled: workingEntry.deferredDraw?.canceled,
        workingDeck: [...(ctx.state.deck ?? [])],
        workingActorHand: [...workingActor.hand],
        liveEntryUnchanged: games.get(gameId) === live,
        liveStateUnchanged: JSON.stringify(live.state) === JSON.stringify(before.state),
        livePendingUnchanged: JSON.stringify(live.pending) === JSON.stringify(before.pending),
        liveDeferredDrawUnchanged: JSON.stringify((live as any).deferredDraw) === JSON.stringify(before.deferredDraw),
        liveLogsUnchanged: JSON.stringify(live.logs) === JSON.stringify(before.logs),
        liveRevisionUnchanged: live.revision === before.revision,
        liveTimerUnchanged: live.pendingTimeout === before.pendingTimeout,
        broadcasts: structuredClone(io.broadcasts),
        resolvedActions: effect.actions,
      };
    }
    return originalResolveEffect(ctx, actor, sourceCardId, effect);
  });

  const ack = await socket.trigger('resolve_pending', { gameId, playerId: OWNER, confirm: true });

  expect(resolveSpy).toHaveBeenCalledTimes(1);
  expect(cancelSnapshot).toEqual({
    canceled: true,
    workingDeck: [EXPECTED_DRAW],
    workingActorHand: [],
    liveEntryUnchanged: true,
    liveStateUnchanged: true,
    livePendingUnchanged: true,
    liveDeferredDrawUnchanged: true,
    liveLogsUnchanged: true,
    liveRevisionUnchanged: true,
    liveTimerUnchanged: true,
    broadcasts: [],
    resolvedActions: [],
  });
  expect(ack).toMatchObject({ ok: true, pending: null });

  const committed = games.get(gameId)!;
  expect(committed).not.toBe(live);
  expect(ack.state).toEqual(committed.state);
  expect(ack.logs).toEqual(committed.logs.slice(-100));
  expect(committed.pending).toBeNull();
  expect((committed as any).deferredDraw).toBeUndefined();
  expect(committed.revision).toBe((before.revision ?? 0) + 1);
  expect(committed.state.deck).toEqual([EXPECTED_DRAW]);
  expect(committed.state.players.find(player => player.id === ACTOR)!.hand).not.toContain(EXPECTED_DRAW);
  expect(committed.logs).toEqual(expect.arrayContaining([
    expect.objectContaining({
      type: 'draw',
      playerId: ACTOR,
      details: expect.objectContaining({ canceled: true, mode: 'official', via: 'socket' }),
    }),
  ]));
  expectCommittedBroadcasts(gameId, committed);
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect((live as any).deferredDraw).toEqual(before.deferredDraw);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(live.pendingTimeout).toBe(before.pendingTimeout);
});
