import express from 'express';
import request from 'supertest';
import gameRouter from '../src/routes/game';
import testHelpersRouter from '../src/routes/testHelpers';
import { games } from '../src/gameStore';
import { createPendingIdentity } from '../src/engine/gameTransaction';
import { registerSocketHandlers } from '../src/socket/handlers';
import * as executor from '../src/engine/executor';

type Broadcast = { room: string; event: string; payload: any; revision: number | undefined };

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
        this.broadcasts.push({ room, event, payload, revision: games.get(gameId)?.revision });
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
  on(event: string, handler: (...args: any[]) => void) { this.handlers.set(event, handler); return this; }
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

const OWNER = 'NON_DRAW_OWNER';
const OPPONENT = 'NON_DRAW_OPPONENT';
const SOURCE = 'NON_DRAW_TRIGGER_SOURCE';
const VICTIM = 'NON_DRAW_DESTROY_VICTIM';
const SAFE_DECK = 'NON_DRAW_SAFE_DECK';

async function seedNonDrawTriggerPending(): Promise<string> {
  const state = {
    players: [
      { id: OWNER, deck: [], hand: [], discard: [], stable: [SOURCE], nursery: [], field: [], action_points: 1 },
      { id: OPPONENT, deck: [], hand: [], discard: [], stable: [VICTIM], nursery: [], field: [], action_points: 1 },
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
      [VICTIM]: { id: VICTIM, type: 'basic_unicorn', effects: [] },
      [SAFE_DECK]: { id: SAFE_DECK, type: 'basic_unicorn', effects: [] },
    },
    turn: { currentPlayerId: OWNER, phase: 'action', has_drawn: true },
    deck: [SAFE_DECK],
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

test('REST resolvePending rolls back a non-draw trigger_effect destroy after resolver mutation fails', async () => {
  const state = {
    players: [
      { id: OWNER, deck: [], hand: [], discard: [], stable: [SOURCE], nursery: [], field: [], action_points: 1 },
      { id: OPPONENT, deck: [], hand: [], discard: [], stable: [VICTIM], nursery: [], field: [], action_points: 1 },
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
      [VICTIM]: { id: VICTIM, type: 'basic_unicorn', effects: [] },
      [SAFE_DECK]: { id: SAFE_DECK, type: 'basic_unicorn', effects: [] },
    },
    turn: { currentPlayerId: OWNER, phase: 'action', has_drawn: true },
    deck: [SAFE_DECK],
    discard: [],
  };
  const created = await request(app).post('/api/game/test/create').send({ state });
  expect(created.status).toBe(200);
  const gameId = created.body.id as string;
  const live = games.get(gameId)!;
  const pending = createPendingIdentity({
    kind: 'trigger_effect',
    trigger: 'on_opponent_play',
    actorId: OWNER,
    sourceCardId: SOURCE,
    effectIdx: 0,
  } as any, live.revision ?? 0);
  live.pending = pending;

  const before = {
    state: structuredClone(live.state),
    pending: structuredClone(live.pending),
    logs: structuredClone(live.logs),
    revision: live.revision,
    pendingTimeout: live.pendingTimeout,
  };
  io.broadcasts = [];

  const originalResolveEffect = executor.resolveEffect;
  let destroyMutationObserved = false;
  jest.spyOn(executor, 'resolveEffect').mockImplementation(async (ctx, actor, sourceCardId, effect) => {
    const result = await originalResolveEffect(ctx, actor, sourceCardId, effect);
    if (sourceCardId === SOURCE) {
      const opponent = ctx.state.players.find(player => player.id === OPPONENT)!;
      destroyMutationObserved = !opponent.stable.includes(VICTIM) && opponent.discard.includes(VICTIM);
      if (destroyMutationObserved) throw new Error('injected failure after non-draw destroy mutation');
    }
    return result;
  });
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

  const resolved = await request(app)
    .post(`/api/game/${gameId}/resolvePending`)
    .send({ byPlayerId: OWNER });

  expect(destroyMutationObserved).toBe(true);
  expect(resolved.status).toBe(500);
  expect(games.get(gameId)).toBe(live);
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(live.pendingTimeout).toBe(before.pendingTimeout);
  expect(io.broadcasts).toEqual([]);
  expect(consoleError).toHaveBeenCalled();
});

test('socket resolve_pending rolls back a non-draw trigger_effect destroy after resolver mutation fails', async () => {
  const gameId = await seedNonDrawTriggerPending();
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
  let destroyMutationObserved = false;
  jest.spyOn(executor, 'resolveEffect').mockImplementation(async (ctx, actor, sourceCardId, effect) => {
    const result = await originalResolveEffect(ctx, actor, sourceCardId, effect);
    if (sourceCardId === SOURCE) {
      const opponent = ctx.state.players.find(player => player.id === OPPONENT)!;
      destroyMutationObserved = !opponent.stable.includes(VICTIM) && opponent.discard.includes(VICTIM);
      if (destroyMutationObserved) throw new Error('injected failure after socket non-draw destroy mutation');
    }
    return result;
  });
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

  const resolved = await socket.trigger('resolve_pending', { gameId, playerId: OWNER });

  expect(destroyMutationObserved).toBe(true);
  expect(resolved).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
  expect(consoleError).toHaveBeenCalled();
  expect(games.get(gameId)).toBe(live);
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(live.pendingTimeout).toBe(before.pendingTimeout);
  expect(io.broadcasts).toEqual([]);
});

test('socket resolve_pending commits a non-draw trigger_effect destroy and publishes once after commit', async () => {
  const gameId = await seedNonDrawTriggerPending();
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
  let enteredEffect!: () => void;
  const effectEntered = new Promise<void>(resolve => { enteredEffect = resolve; });
  let releaseEffect!: () => void;
  const effectGate = new Promise<void>(resolve => { releaseEffect = resolve; });
  let destroyMutationSnapshot: any = null;
  const resolveSpy = jest.spyOn(executor, 'resolveEffect').mockImplementation(async (ctx, actor, sourceCardId, effect) => {
    const result = await originalResolveEffect(ctx, actor, sourceCardId, effect);
    if (sourceCardId === SOURCE) {
      const opponent = ctx.state.players.find(player => player.id === OPPONENT)!;
      if (!opponent.stable.includes(VICTIM) && opponent.discard.includes(VICTIM)) {
        destroyMutationSnapshot = {
          workingStable: [...opponent.stable],
          workingDiscard: [...opponent.discard],
          sameLiveEntry: games.get(gameId) === live,
          liveStateUnchanged: JSON.stringify(live.state) === JSON.stringify(before.state),
          livePendingUnchanged: JSON.stringify(live.pending) === JSON.stringify(before.pending),
          liveLogsUnchanged: JSON.stringify(live.logs) === JSON.stringify(before.logs),
          liveRevisionUnchanged: live.revision === before.revision,
          liveTimerUnchanged: live.pendingTimeout === before.pendingTimeout,
          broadcasts: structuredClone(io.broadcasts),
        };
        enteredEffect();
        await effectGate;
      }
    }
    return result;
  });

  try {
    const pendingResolve = socket.trigger('resolve_pending', { gameId, playerId: OWNER });
    await effectEntered;

    expect(destroyMutationSnapshot).toEqual({
      workingStable: [],
      workingDiscard: [VICTIM],
      sameLiveEntry: true,
      liveStateUnchanged: true,
      livePendingUnchanged: true,
      liveLogsUnchanged: true,
      liveRevisionUnchanged: true,
      liveTimerUnchanged: true,
      broadcasts: [],
    });
    expect(games.get(gameId)).toBe(live);
    expect(live.state).toEqual(before.state);
    expect(live.pending).toEqual(before.pending);
    expect(live.logs).toEqual(before.logs);
    expect(live.revision).toBe(before.revision);
    expect(live.pendingTimeout).toBe(before.pendingTimeout);
    expect(io.broadcasts).toEqual([]);

    releaseEffect();
    const resolved = await pendingResolve;

    expect(resolved.ok).toBe(true);
    expect(resolved.pending).toBeNull();
    const committed = games.get(gameId)!;
    expect(committed).not.toBe(live);
    expect(resolved.state).toEqual(committed.state);
    const committedOpponent = committed.state.players.find(player => player.id === OPPONENT)!;
    expect(committedOpponent.stable).not.toContain(VICTIM);
    expect(committedOpponent.discard).toContain(VICTIM);
    expect(committed.pending).toBeNull();
    expect(committed.revision).toBe((before.revision ?? 0) + 1);

    expect(io.broadcasts.map(({ event }) => event)).toEqual(['state_update', 'pending_update', 'logs_update']);
    expect(io.broadcasts.every(({ room }) => room === `game:${gameId}`)).toBe(true);
    expect(io.broadcasts.every(({ revision }) => revision === committed.revision)).toBe(true);
    expect(io.broadcasts[0].payload).toBe(committed.state);
    expect(io.broadcasts[1].payload).toBeNull();
    expect(io.broadcasts[2].payload).toEqual(committed.logs.slice(-100));
  } finally {
    releaseEffect();
    resolveSpy.mockRestore();
  }
});

test('REST resolvePending commits a non-draw trigger_effect destroy and publishes once', async () => {
  const state = {
    players: [
      { id: OWNER, deck: [], hand: [], discard: [], stable: [SOURCE], nursery: [], field: [], action_points: 1 },
      { id: OPPONENT, deck: [], hand: [], discard: [], stable: [VICTIM], nursery: [], field: [], action_points: 1 },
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
      [VICTIM]: { id: VICTIM, type: 'basic_unicorn', effects: [] },
      [SAFE_DECK]: { id: SAFE_DECK, type: 'basic_unicorn', effects: [] },
    },
    turn: { currentPlayerId: OWNER, phase: 'action', has_drawn: true },
    deck: [SAFE_DECK],
    discard: [],
  };
  const created = await request(app).post('/api/game/test/create').send({ state });
  expect(created.status).toBe(200);
  const gameId = created.body.id as string;
  const live = games.get(gameId)!;
  const pending = createPendingIdentity({
    kind: 'trigger_effect',
    trigger: 'on_opponent_play',
    actorId: OWNER,
    sourceCardId: SOURCE,
    effectIdx: 0,
  } as any, live.revision ?? 0);
  live.pending = pending;

  const before = {
    state: structuredClone(live.state),
    pending: structuredClone(live.pending),
    logs: structuredClone(live.logs),
    revision: live.revision,
  };
  io.broadcasts = [];

  const originalResolveEffect = executor.resolveEffect;
  let destroyMutationSnapshot: any = null;
  const resolveSpy = jest.spyOn(executor, 'resolveEffect').mockImplementation(async (ctx, actor, sourceCardId, effect) => {
    const result = await originalResolveEffect(ctx, actor, sourceCardId, effect);
    if (sourceCardId === SOURCE) {
      const opponent = ctx.state.players.find(player => player.id === OPPONENT)!;
      if (!opponent.stable.includes(VICTIM) && opponent.discard.includes(VICTIM)) {
        destroyMutationSnapshot = {
          workingStable: [...opponent.stable],
          workingDiscard: [...opponent.discard],
          sameLiveEntry: games.get(gameId) === live,
          liveStateUnchanged: JSON.stringify(live.state) === JSON.stringify(before.state),
          livePendingUnchanged: JSON.stringify(live.pending) === JSON.stringify(before.pending),
          liveLogsUnchanged: JSON.stringify(live.logs) === JSON.stringify(before.logs),
          liveRevisionUnchanged: live.revision === before.revision,
          broadcasts: structuredClone(io.broadcasts),
        };
      }
    }
    return result;
  });

  try {
    const resolved = await request(app)
      .post(`/api/game/${gameId}/resolvePending`)
      .send({ byPlayerId: OWNER });

    expect(destroyMutationSnapshot).toEqual({
      workingStable: [],
      workingDiscard: [VICTIM],
      sameLiveEntry: true,
      liveStateUnchanged: true,
      livePendingUnchanged: true,
      liveLogsUnchanged: true,
      liveRevisionUnchanged: true,
      broadcasts: [],
    });
    expect(resolved.status).toBe(200);
    expect(resolved.body.pending).toBeUndefined();
    expect(resolved.body.players.find((player: any) => player.id === OPPONENT).stable).not.toContain(VICTIM);
    expect(resolved.body.players.find((player: any) => player.id === OPPONENT).discard).toContain(VICTIM);

    const committed = games.get(gameId)!;
    expect(committed).not.toBe(live);
    expect(committed.state).toEqual(resolved.body);
    const committedOpponent = committed.state.players.find(player => player.id === OPPONENT)!;
    expect(committedOpponent.stable).not.toContain(VICTIM);
    expect(committedOpponent.discard).toContain(VICTIM);
    expect(committed.pending).toBeNull();
    expect(committed.revision).toBe((before.revision ?? 0) + 1);

    expect(io.broadcasts.map(({ event }) => event)).toEqual(['state_update', 'pending_update', 'logs_update']);
    expect(io.broadcasts.every(({ room }) => room === `game:${gameId}`)).toBe(true);
    expect(io.broadcasts[0].payload).toEqual(committed.state);
    expect(io.broadcasts[1].payload).toBeNull();
    expect(io.broadcasts[2].payload).toEqual(committed.logs.slice(-100));
  } finally {
    resolveSpy.mockRestore();
  }
});
