import express from 'express';
import request from 'supertest';
import * as fs from 'fs';
import * as path from 'path';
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
        this.broadcasts.push({ room, event, payload: structuredClone(payload), revision: games.get(gameId)?.revision });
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
app.use('/api/game', gameRouter);
app.use('/api/game', testHelpersRouter);
const io = new FakeIo();
(app as any).set('io', io);
registerSocketHandlers(io as any);
const socket = io.connect(new FakeSocket());

const SOURCE_ID = 'archangel_unicorn_ultimate';
const CATALOG_PATH = path.join(__dirname, '..', 'data', 'catalog.v2.json');
const rawCatalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
const catalog: any[] = Array.isArray(rawCatalog) ? rawCatalog : rawCatalog.cards || rawCatalog.data || [];
const sourceCard = catalog.find(card => String(card.id) === SOURCE_ID);

async function openRealTurnStartPending(): Promise<string> {
  expect(sourceCard).toBeDefined();
  const effectIdx = sourceCard.effects.findIndex((effect: any) => effect.trigger === 'on_turn_start' && effect.optional === true);
  expect(effectIdx).toBeGreaterThanOrEqual(0);

  const state = {
    players: [
      { id: 'p1', deck: [], hand: ['h1'], discard: [], stable: [SOURCE_ID], nursery: [], field: [], action_points: 1 },
      { id: 'p2', deck: [], hand: [], discard: [], stable: [], nursery: [], field: [], action_points: 1 },
    ],
    cards: {
      [SOURCE_ID]: JSON.parse(JSON.stringify(sourceCard)),
      h1: { id: 'h1', type: 'basic_unicorn', effects: [] },
      z1: { id: 'z1', type: 'basic_unicorn', effects: [] },
      z2: { id: 'z2', type: 'basic_unicorn', effects: [] },
    },
    turn: { currentPlayerId: 'p1', phase: 'begin_turn', has_drawn: false },
    deck: ['z1', 'z2'],
    discard: [],
  };
  const created = await request(app).post('/api/game/test/create').send({ state });
  expect(created.status).toBe(200);
  const gameId = created.body.id as string;

  const started = await request(app).post(`/api/game/${gameId}/turnStart`).send({});
  expect(started.status).toBe(200);
  expect(started.body.pending).toMatchObject({ kind: 'prompt', actorId: 'p1' });
  const activated = await request(app)
    .post(`/api/game/${gameId}/turnStart/activate`)
    .send({ sourceCardId: SOURCE_ID, effectIdx });
  expect(activated.status).toBe(200);
  expect(activated.body.pending).toMatchObject({
    kind: 'turn_start_effect', actorId: 'p1', sourceCardId: SOURCE_ID, effectIdx,
  });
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

test('socket resolve_pending rolls back a turn_start_effect draw after resolver failure', async () => {
  const gameId = await openRealTurnStartPending();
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
  let drawObserved = false;
  jest.spyOn(executor, 'resolveEffect').mockImplementation(async (ctx, actor, cardId, effect) => {
    const result = await originalResolveEffect(ctx, actor, cardId, effect);
    const workingPlayer = ctx.state.players.find(player => player.id === 'p1')!;
    drawObserved = workingPlayer.hand.length === before.state.players[0].hand.length + 1
      && (ctx.state.deck ?? []).length === (before.state.deck ?? []).length - 1;
    if (drawObserved) throw new Error('injected socket failure after catalog turn_start_effect draw');
    return result;
  });
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

  const ack = await socket.trigger('resolve_pending', { gameId, playerId: 'p1' });

  expect(drawObserved).toBe(true);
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

test('socket resolve_pending commits a turn_start_effect draw and publishes after commit', async () => {
  const gameId = await openRealTurnStartPending();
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
  let enteredEffect!: () => void;
  const effectEntered = new Promise<void>(resolve => { enteredEffect = resolve; });
  let releaseEffect!: () => void;
  const effectGate = new Promise<void>(resolve => { releaseEffect = resolve; });
  let drawSnapshot: any = null;
  const resolveSpy = jest.spyOn(executor, 'resolveEffect').mockImplementation(async (ctx, actor, cardId, effect) => {
    const result = await originalResolveEffect(ctx, actor, cardId, effect);
    const workingPlayer = ctx.state.players.find(player => player.id === 'p1')!;
    if (workingPlayer.hand.length === before.state.players[0].hand.length + 1
      && (ctx.state.deck ?? []).length === (before.state.deck ?? []).length - 1) {
      drawSnapshot = {
        workingHand: [...workingPlayer.hand],
        workingDeck: [...(ctx.state.deck ?? [])],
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
    return result;
  });

  try {
    const resolving = socket.trigger('resolve_pending', { gameId, playerId: 'p1' });
    await effectEntered;

    expect(drawSnapshot).toMatchObject({
      workingHand: [...before.state.players[0].hand, 'z2'],
      workingDeck: ['z1'],
      sameLiveEntry: true,
      liveStateUnchanged: true,
      livePendingUnchanged: true,
      liveLogsUnchanged: true,
      liveRevisionUnchanged: true,
      liveTimerUnchanged: true,
      broadcasts: [],
    });
    expect(live.state).toEqual(before.state);
    expect(live.pending).toEqual(before.pending);
    expect(live.logs).toEqual(before.logs);
    expect(live.revision).toBe(before.revision);
    expect(live.pendingTimeout).toBe(before.pendingTimeout);
    expect(io.broadcasts).toEqual([]);

    releaseEffect();
    const ack = await resolving;

    expect(ack.ok).toBe(true);
    expect(ack.pending).toBeNull();
    const committed = games.get(gameId)!;
    expect(committed).not.toBe(live);
    expect(ack.state).toEqual(committed.state);
    const committedPlayer = committed.state.players.find(player => player.id === 'p1')!;
    expect(committedPlayer.hand).toEqual([...before.state.players[0].hand, 'z2']);
    expect(committed.state.deck).toEqual(['z1']);
    expect(committed.pending).toBeNull();
    expect(committed.revision).toBe((before.revision ?? 0) + 1);

    expect(io.broadcasts.map(({ event }) => event)).toEqual(['state_update', 'pending_update', 'logs_update']);
    expect(io.broadcasts.every(({ room }) => room === `game:${gameId}`)).toBe(true);
    expect(io.broadcasts.every(({ revision }) => revision === committed.revision)).toBe(true);
    expect(io.broadcasts[0].payload).toEqual(committed.state);
    expect(io.broadcasts[1].payload).toBeNull();
    expect(io.broadcasts[2].payload).toEqual(committed.logs.slice(-100));
  } finally {
    releaseEffect();
    resolveSpy.mockRestore();
  }
});
