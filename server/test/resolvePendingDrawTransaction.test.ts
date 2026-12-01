import express from 'express';
import request from 'supertest';
import gameRouter from '../src/routes/game';
import testHelpersRouter from '../src/routes/testHelpers';
import { games } from '../src/gameStore';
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

  connect(socket: FakeSocket): FakeSocket {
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

const ACTOR = 'DRAW_ACTOR';
const OWNER_A = 'DRAW_OWNER_A';
const OWNER_B = 'DRAW_OWNER_B';
const REACTION_A = 'DRAW_REACTION_A';
const REACTION_B = 'DRAW_REACTION_B';
const EFFECT_CARD = 'EFFECT_CARD';
const OFFICIAL_CARD = 'OFFICIAL_CARD';
const GUARD_CARD = 'GUARD_CARD';

async function seedQueuedDraw(): Promise<string> {
  const reaction = (id: string, actions: any[]) => ({
    id,
    type: 'upgrade',
    effects: [{ trigger: 'on_opponent_would_draw', optional: true, actions }],
  });
  const card = (id: string) => ({ id, type: 'basic_unicorn', effects: [] });
  const state = {
    players: [
      { id: ACTOR, deck: [], hand: [], discard: [], stable: [], nursery: [], field: [], action_points: 1 },
      { id: OWNER_A, deck: [], hand: [], discard: [], stable: [REACTION_A], nursery: [], field: [], action_points: 1 },
      { id: OWNER_B, deck: [], hand: [], discard: [], stable: [REACTION_B], nursery: [], field: [], action_points: 1 },
    ],
    cards: {
      [REACTION_A]: reaction(REACTION_A, [{ kind: 'draw', targets: { scope: 'self', zone: 'deck', quantity: { value: 1 } } }]),
      [REACTION_B]: reaction(REACTION_B, []),
      [EFFECT_CARD]: card(EFFECT_CARD),
      [OFFICIAL_CARD]: card(OFFICIAL_CARD),
      [GUARD_CARD]: card(GUARD_CARD),
    },
    turn: { currentPlayerId: ACTOR, phase: 'begin_turn', has_drawn: false },
    deck: [GUARD_CARD, OFFICIAL_CARD, EFFECT_CARD],
    discard: [],
  };
  const created = await request(app).post('/api/game/test/create').send({ state });
  expect(created.status).toBe(200);
  return created.body.id as string;
}

async function openDraw(mode: 'rest' | 'socket', gameId: string) {
  if (mode === 'rest') {
    return request(app).post(`/api/game/${gameId}/draw`).send({ playerId: ACTOR });
  }
  return socket.trigger('draw_card', { gameId, playerId: ACTOR });
}

async function seedEffectDrawContinuation(): Promise<string> {
  const actionId = 'CONTINUATION_DRAW_ACTION';
  const drawWatcherId = 'CONTINUATION_DRAW_WATCHER';
  const downstreamWatcherId = 'CONTINUATION_DOWNSTREAM_WATCHER';
  const drawnId = 'CONTINUATION_DRAWN_CARD';
  const officialDrawId = 'CONTINUATION_OFFICIAL_DRAW_CARD';
  const state = {
    players: [
      { id: ACTOR, deck: [], hand: [actionId], discard: [], stable: [], nursery: [], field: [], action_points: 1 },
      { id: OWNER_A, deck: [], hand: [], discard: [], stable: [drawWatcherId], nursery: [], field: [], action_points: 1 },
    ],
    cards: {
      [actionId]: {
        id: actionId,
        type: 'magic',
        effects: [{ trigger: 'on_play', actions: [
          { kind: 'draw', targets: { scope: 'self', zone: 'deck', quantity: { value: 1 } } },
        ] }],
      },
      [drawWatcherId]: { id: drawWatcherId, type: 'upgrade', effects: [{ trigger: 'on_opponent_would_draw', optional: true, actions: [] }] },
      [downstreamWatcherId]: { id: downstreamWatcherId, type: 'upgrade', effects: [{ trigger: 'on_opponent_would_draw', optional: true, actions: [] }] },
      [officialDrawId]: { id: officialDrawId, type: 'basic_unicorn', effects: [] },
      [drawnId]: { id: drawnId, type: 'basic_unicorn', effects: [] },
    },
    turn: { currentPlayerId: ACTOR, phase: 'action', has_drawn: false },
    deck: [drawnId, officialDrawId],
    discard: [],
  };
  const created = await request(app).post('/api/game/test/create').send({ state });
  expect(created.status).toBe(200);
  const gameId = created.body.id as string;
  const played = await request(app).post(`/api/game/${gameId}/play`).send({ cardId: actionId });
  expect(played.status).toBe(200);
  expect(played.body.pending?.kind).toBe('trigger_effect');
  const live = games.get(gameId)!;
  expect(live.pending).toMatchObject({ kind: 'trigger_effect', actorId: OWNER_A });
  expect(live.continuation).toBeDefined();
  (live as any).pendingQueue = [];
  expect(live.state.players.find(player => player.id === ACTOR)!.hand).not.toContain(drawnId);
  live.state.players.find(player => player.id === OWNER_A)!.stable = [downstreamWatcherId];
  live.state.turn.phase = 'begin_turn' as any;
  live.state.turn.has_drawn = false;
  (live as any).deferredDraw = { playerId: ACTOR, via: 'rest', canceled: false };
  return gameId;
}

async function resolve(mode: 'rest' | 'socket', gameId: string, owner: string, confirm: boolean, cardId?: string) {
  if (mode === 'rest') {
    return request(app).post(`/api/game/${gameId}/resolvePending`).send({ byPlayerId: owner, confirm, ...(cardId ? { cardId } : {}) });
  }
  return socket.trigger('resolve_pending', { gameId, playerId: owner, body: { confirm, ...(cardId ? { cardId } : {}) } });
}

function successful(result: any): boolean {
  return typeof result.status === 'number' ? result.status === 200 : result.ok === true;
}

function expectCommittedPublications(gameId: string, revision: number, state: any) {
  expect(io.broadcasts).toHaveLength(3);
  expect(io.broadcasts.map(event => event.event)).toEqual(['state_update', 'pending_update', 'logs_update']);
  for (const event of io.broadcasts) {
    expect(event.room).toBe(`game:${gameId}`);
    expect(event.revision).toBe(revision);
    if (event.event === 'state_update') expect(event.payload).toBe(state);
  }
}

beforeEach(() => {
  for (const entry of games.values()) {
    if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
  }
  games.clear();
  io.broadcasts = [];
});

afterEach(() => {
  for (const entry of games.values()) {
    if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
  }
  games.clear();
  jest.restoreAllMocks();
});

describe.each(['rest', 'socket'] as const)('%s manual resolvePendingNow effect-draw transaction boundary', mode => {
  test('keeps publications and pending-timer effects staged until the effect-draw commit', async () => {
    const gameId = await seedQueuedDraw();
    const opened = await openDraw(mode, gameId);
    expect(successful(opened)).toBe(true);
    const live = games.get(gameId)!;
    expect(live.pending?.kind).toBe('trigger_effect');
    expect(live.pendingQueue).toHaveLength(1);
    const originalTimeout = live.pendingTimeout;
    const before = {
      state: structuredClone(live.state),
      pending: structuredClone(live.pending),
      pendingQueue: structuredClone(live.pendingQueue ?? []),
      deferredDraw: structuredClone((live as any).deferredDraw),
      logs: structuredClone(live.logs),
      revision: live.revision,
    };
    io.broadcasts = [];

    let enteredEffect!: () => void;
    const effectEntered = new Promise<void>(resolve => { enteredEffect = resolve; });
    let releaseEffect!: () => void;
    const effectGate = new Promise<void>(resolve => { releaseEffect = resolve; });
    const originalResolveEffect = executor.resolveEffect;
    jest.spyOn(executor, 'resolveEffect').mockImplementation(async (ctx, player, sourceCardId, effect) => {
      const resolution = await originalResolveEffect(ctx, player, sourceCardId, effect);
      if (sourceCardId !== REACTION_A) return resolution;
      enteredEffect();
      await effectGate;
      return resolution;
    });
    const pendingRequest = mode === 'rest'
      ? request(app)
        .post(`/api/game/${gameId}/resolvePending`)
        .send({ byPlayerId: OWNER_A, confirm: true })
        .then(response => response)
      : resolve('socket', gameId, OWNER_A, true);
    await effectEntered;

    // Effect mutation has happened in the working copy, but live state and all
    // externally visible work must remain unchanged before runGameTransaction commits.
    expect(games.get(gameId)).toBe(live);
    expect(live.state).toEqual(before.state);
    expect(live.pending).toEqual(before.pending);
    expect(live.pendingQueue).toEqual(before.pendingQueue);
    expect((live as any).deferredDraw).toEqual(before.deferredDraw);
    expect(live.logs).toEqual(before.logs);
    expect(live.revision).toBe(before.revision);
    expect(live.pendingTimeout).toBe(originalTimeout);
    expect(io.broadcasts).toEqual([]);

    releaseEffect();
    const result = await pendingRequest;

    if (mode === 'rest') expect(result.status).toBe(200);
    else expect(result.ok).toBe(true);
    const committed = games.get(gameId)!;
    expect(committed.revision).toBe((before.revision ?? 0) + 1);
    expect(committed.pending?.actorId).toBe(OWNER_B);
    expect(committed.state.players.find(player => player.id === OWNER_A)!.hand).toContain(EFFECT_CARD);
    expect(committed.pendingTimeout).not.toBe(originalTimeout);
    expect(committed.pendingTimeout).toBeDefined();
    expectCommittedPublications(gameId, committed.revision!, committed.state);
  });
});

describe.each(['rest', 'socket'] as const)('%s manual resolve of a played effect-draw continuation', mode => {
  test('rolls back the resumed play-effect draw and staged work when continuation resolution fails', async () => {
    const gameId = await seedEffectDrawContinuation();
    const live = games.get(gameId)!;
    expect(live.pending?.kind).toBe('trigger_effect');
    expect(live.continuation).toBeDefined();
    const before = {
      state: structuredClone(live.state),
      pending: structuredClone(live.pending),
      pendingQueue: structuredClone(live.pendingQueue ?? []),
      deferredDraw: structuredClone((live as any).deferredDraw),
      continuation: structuredClone(live.continuation),
      logs: structuredClone(live.logs),
      revision: live.revision,
      pendingTimeout: live.pendingTimeout,
    };
    io.broadcasts = [];

    const originalResolveEffect = executor.resolveEffect;
    let effectDrawObserved = false;
    jest.spyOn(executor, 'resolveEffect').mockImplementation(async (ctx, player, sourceCardId, effect) => {
      const resolution = await originalResolveEffect(ctx, player, sourceCardId, effect);
      if (sourceCardId === 'CONTINUATION_DRAW_ACTION') {
        effectDrawObserved = ctx.state.players.find(candidate => candidate.id === ACTOR)!.hand
          .includes('CONTINUATION_OFFICIAL_DRAW_CARD');
        if (effectDrawObserved) throw new Error('injected failure after resumed play-effect draw');
      }
      return resolution;
    });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await resolve(mode, gameId, OWNER_A, true);

    expect(effectDrawObserved).toBe(true);
    expect(successful(result)).toBe(false);
    expect(mode === 'rest' ? result.status : result.code).toBe(mode === 'rest' ? 500 : 'BAD_REQUEST');
    expect(consoleError).toHaveBeenCalled();
    expect(games.get(gameId)).toBe(live);
    expect(live.state).toEqual(before.state);
    expect(live.pending).toEqual(before.pending);
    expect(live.pendingQueue).toEqual(before.pendingQueue);
    expect((live as any).deferredDraw).toEqual(before.deferredDraw);
    expect(live.continuation).toEqual(before.continuation);
    expect(live.logs).toEqual(before.logs);
    expect(live.revision).toBe(before.revision);
    expect(live.pendingTimeout).toBe(before.pendingTimeout);
    expect(io.broadcasts).toEqual([]);
  });

  test('commits the effect draw once, completes continuation/deferred draw, and rejects a duplicate resolve', async () => {
    const gameId = await seedEffectDrawContinuation();
    const live = games.get(gameId)!;
    expect(live.pending?.kind).toBe('trigger_effect');
    expect(live.continuation).toBeDefined();
    const before = {
      state: structuredClone(live.state),
      pending: structuredClone(live.pending),
      pendingQueue: structuredClone(live.pendingQueue ?? []),
      deferredDraw: structuredClone((live as any).deferredDraw),
      continuation: structuredClone(live.continuation),
      logs: structuredClone(live.logs),
      revision: live.revision,
      pendingTimeout: live.pendingTimeout,
    };
    io.broadcasts = [];

    let enteredEffect!: () => void;
    const effectEntered = new Promise<void>(resolve => { enteredEffect = resolve; });
    let releaseEffect!: () => void;
    const effectGate = new Promise<void>(resolve => { releaseEffect = resolve; });
    let effectDrawCount = 0;
    const originalResolveEffect = executor.resolveEffect;
    jest.spyOn(executor, 'resolveEffect').mockImplementation(async (ctx, player, sourceCardId, effect) => {
      const resolution = await originalResolveEffect(ctx, player, sourceCardId, effect);
      if (sourceCardId === 'CONTINUATION_DRAW_ACTION') {
        const actorHand = ctx.state.players.find(candidate => candidate.id === ACTOR)!.hand;
        effectDrawCount = actorHand.filter(id => id === 'CONTINUATION_OFFICIAL_DRAW_CARD').length;
        enteredEffect();
        await effectGate;
      }
      return resolution;
    });
    const pendingRequest = resolve(mode, gameId, OWNER_A, true);
    await effectEntered;

    // The play-effect draw is visible in the transaction working copy only.
    // The helper's deferred official draw remains a separate, later draw.
    expect(effectDrawCount).toBe(1);
    expect(games.get(gameId)).toBe(live);
    expect(live.state).toEqual(before.state);
    expect(live.pending).toEqual(before.pending);
    expect(live.pendingQueue).toEqual(before.pendingQueue);
    expect((live as any).deferredDraw).toEqual(before.deferredDraw);
    expect(live.continuation).toEqual(before.continuation);
    expect(live.logs).toEqual(before.logs);
    expect(live.revision).toBe(before.revision);
    expect(live.pendingTimeout).toBe(before.pendingTimeout);
    expect(io.broadcasts).toEqual([]);

    releaseEffect();
    const result = await pendingRequest;
    expect(successful(result)).toBe(true);
    const committed = games.get(gameId)!;
    const actorHand = committed.state.players.find(player => player.id === ACTOR)!.hand;
    expect(actorHand.filter(id => id === 'CONTINUATION_OFFICIAL_DRAW_CARD')).toHaveLength(1);
    expect(actorHand).not.toContain('CONTINUATION_DRAWN_CARD');
    expect(committed.pending?.kind).toBe('trigger_effect');
    expect(committed.continuation).toBeDefined();
    expect(committed.revision).toBe((before.revision ?? 0) + 1);
    expectCommittedPublications(gameId, committed.revision!, committed.state);

    // Resolve the downstream window opened by the effect draw. Only after it
    // closes may the separately staged official draw run and finalize.
    io.broadcasts = [];
    const downstream = await resolve(mode, gameId, OWNER_A, true);
    expect(successful(downstream)).toBe(true);
    const finalized = games.get(gameId)!;
    const finalActorHand = finalized.state.players.find(player => player.id === ACTOR)!.hand;
    expect(finalActorHand.filter(id => id === 'CONTINUATION_OFFICIAL_DRAW_CARD')).toHaveLength(1);
    expect(finalActorHand.filter(id => id === 'CONTINUATION_DRAWN_CARD')).toHaveLength(1);
    expect(finalized.pending).toBeNull();
    expect(finalized.continuation).toBeUndefined();
    expect((finalized as any).deferredDraw).toBeUndefined();
    expect(finalized.revision).toBe((before.revision ?? 0) + 2);
    expect(finalized.logs.filter(log => log.type === 'draw' && log.details?.mode === 'official')).toHaveLength(1);
    expectCommittedPublications(gameId, finalized.revision!, finalized.state);

    // A stale duplicate resolve must not replay either draw or the continuation finalizer.
    io.broadcasts = [];
    const duplicate = await resolve(mode, gameId, OWNER_A, true);
    expect(successful(duplicate)).toBe(false);
    expect(finalized.revision).toBe((before.revision ?? 0) + 2);
    expect(finalized.state.players.find(player => player.id === ACTOR)!.hand).toEqual(finalActorHand);
    expect(finalized.logs.filter(log => log.type === 'draw')).toHaveLength(2);
    expect(io.broadcasts).toEqual([]);
  });
});

describe.each(['rest', 'socket'] as const)('%s manual resolve for queued draw-trigger windows', mode => {
  test('rolls back the effect-draw mutation and downstream queued trigger on failure', async () => {
    const gameId = await seedQueuedDraw();
    const opened = await openDraw(mode, gameId);
    expect(successful(opened)).toBe(true);
    const live = games.get(gameId)!;
    expect(live.pending?.actorId).toBe(OWNER_A);
    const before = {
      state: structuredClone(live.state),
      pending: structuredClone(live.pending),
      pendingQueue: structuredClone(live.pendingQueue ?? []),
      deferredDraw: structuredClone((live as any).deferredDraw),
      logs: structuredClone(live.logs),
      revision: live.revision,
      pendingTimeout: live.pendingTimeout,
    };
    io.broadcasts = [];

    const originalResolveEffect = executor.resolveEffect;
    let drawMutationObserved = false;
    let downstreamQueueMutationObserved = false;
    jest.spyOn(executor, 'resolveEffect').mockImplementationOnce(async (ctx, player, sourceCardId, effect) => {
      const resolution = await originalResolveEffect(ctx, player, sourceCardId, effect);
      if (sourceCardId === REACTION_A) {
        drawMutationObserved = ctx.state.players.find(candidate => candidate.id === OWNER_A)!.hand.includes(EFFECT_CARD);
        downstreamQueueMutationObserved = (ctx.entry?.pendingQueue?.length ?? 0) > before.pendingQueue.length;
        if (drawMutationObserved && downstreamQueueMutationObserved) {
          throw new Error('injected failure after effect draw and downstream trigger queue mutation');
        }
      }
      return resolution;
    });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await resolve(mode, gameId, OWNER_A, true);

    expect(drawMutationObserved).toBe(true);
    expect(downstreamQueueMutationObserved).toBe(true);
    expect(successful(result)).toBe(false);
    expect(mode === 'rest' ? result.status : result.code).toBe(mode === 'rest' ? 500 : 'BAD_REQUEST');
    expect(consoleError).toHaveBeenCalled();
    expect(games.get(gameId)).toBe(live);
    expect(live.state).toEqual(before.state);
    expect(live.pending).toEqual(before.pending);
    expect(live.pendingQueue).toEqual(before.pendingQueue);
    expect((live as any).deferredDraw).toEqual(before.deferredDraw);
    expect(live.logs).toEqual(before.logs);
    expect(live.revision).toBe(before.revision);
    expect(live.pendingTimeout).toBe(before.pendingTimeout);
    expect(io.broadcasts).toEqual([]);
  });

  test('rolls back a resolved effect and buffered/staged work when the resolver fails', async () => {
    const gameId = await seedQueuedDraw();
    const opened = await openDraw(mode, gameId);
    expect(successful(opened)).toBe(true);
    const live = games.get(gameId)!;
    expect(live.pending?.kind).toBe('trigger_effect');
    expect(live.pending?.actorId).toBe(OWNER_A);
    expect(live.pendingQueue).toHaveLength(1);
    expect((live as any).deferredDraw).toMatchObject({ playerId: ACTOR, canceled: false });
    io.broadcasts = [];

    const before = {
      state: structuredClone(live.state),
      pending: structuredClone(live.pending),
      pendingQueue: structuredClone(live.pendingQueue ?? []),
      deferredDraw: structuredClone((live as any).deferredDraw),
      logs: structuredClone(live.logs),
      revision: live.revision,
      pendingTimeout: live.pendingTimeout,
    };
    const originalResolveEffect = executor.resolveEffect;
    jest.spyOn(executor, 'resolveEffect').mockImplementationOnce(async (ctx, player, sourceCardId, effect) => {
      await originalResolveEffect(ctx, player, sourceCardId, effect);
      throw new Error('injected failure after effect mutation');
    });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await resolve(mode, gameId, OWNER_A, true);

    expect(successful(result)).toBe(false);
    expect(mode === 'rest' ? result.status : result.code).toBe(mode === 'rest' ? 500 : 'BAD_REQUEST');
    expect(consoleError).toHaveBeenCalled();
    expect(games.get(gameId)).toBe(live);
    expect(live.state).toEqual(before.state);
    expect(live.pending).toEqual(before.pending);
    expect(live.pendingQueue).toEqual(before.pendingQueue);
    expect((live as any).deferredDraw).toEqual(before.deferredDraw);
    expect(live.logs).toEqual(before.logs);
    expect(live.revision).toBe(before.revision);
    expect(live.pendingTimeout).toBe(before.pendingTimeout);
    expect(io.broadcasts).toEqual([]);
  });

  test('commits each queued window before one publication batch and resumes the official draw once', async () => {
    const gameId = await seedQueuedDraw();
    const opened = await openDraw(mode, gameId);
    expect(successful(opened)).toBe(true);
    const startingRevision = games.get(gameId)!.revision ?? 0;
    expect(games.get(gameId)!.pendingQueue).toHaveLength(1);
    io.broadcasts = [];

    const first = await resolve(mode, gameId, OWNER_A, true);
    expect(successful(first)).toBe(true);
    expect(games.get(gameId)!.pending?.actorId).toBe(OWNER_B);
    let committed = games.get(gameId)!;
    expect(committed.revision).toBe(startingRevision + 1);
    expect(committed.state.players.find(player => player.id === OWNER_A)!.hand.filter(id => id === EFFECT_CARD)).toHaveLength(1);
    expect(committed.state.players.find(player => player.id === ACTOR)!.hand).not.toContain(OFFICIAL_CARD);
    expect(committed.state.deck).toEqual([GUARD_CARD, OFFICIAL_CARD]);
    expectCommittedPublications(gameId, committed.revision!, committed.state);
    io.broadcasts = [];

    const second = await resolve(mode, gameId, OWNER_B, true);
    expect(successful(second)).toBe(true);
    committed = games.get(gameId)!;
    expect(committed.pending).toMatchObject({
      kind: 'trigger_effect',
      actorId: OWNER_B,
      trigger: 'on_opponent_would_draw',
      status: 'open',
    });
    expect(committed.revision).toBe(startingRevision + 2);
    expect(committed.state.players.find(player => player.id === OWNER_A)!.hand.filter(id => id === EFFECT_CARD)).toHaveLength(1);
    expect(committed.state.players.find(player => player.id === ACTOR)!.hand).not.toContain(OFFICIAL_CARD);
    expect(committed.state.deck).toEqual([GUARD_CARD, OFFICIAL_CARD]);
    expect((committed as any).deferredDraw).toBeDefined();
    expect(committed.logs.filter(log => log.type === 'draw' && log.details?.mode === 'official')).toHaveLength(0);
    expectCommittedPublications(gameId, committed.revision!, committed.state);
    io.broadcasts = [];

    const third = await resolve(mode, gameId, OWNER_B, true);
    expect(successful(third)).toBe(true);
    expect(games.get(gameId)!.pending).toBeNull();
    committed = games.get(gameId)!;
    expect(committed.revision).toBe(startingRevision + 3);
    expect(committed.state.players.find(player => player.id === OWNER_A)!.hand.filter(id => id === EFFECT_CARD)).toHaveLength(1);
    expect(committed.state.players.find(player => player.id === ACTOR)!.hand.filter(id => id === OFFICIAL_CARD)).toHaveLength(1);
    expect(committed.state.deck).toEqual([GUARD_CARD]);
    expect((committed as any).deferredDraw).toBeUndefined();
    expect(committed.logs.filter(log => log.type === 'draw' && log.details?.mode === 'official')).toHaveLength(1);
    expectCommittedPublications(gameId, committed.revision!, committed.state);
  });
});
