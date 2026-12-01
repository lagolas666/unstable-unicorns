import express from 'express';
import request from 'supertest';
import { games } from '../src/gameStore';
import { registerSocketHandlers } from '../src/socket/handlers';
import * as executor from '../src/engine/executor';
import gameRouter from '../src/routes/game';
import testHelpersRouter from '../src/routes/testHelpers';

type Broadcast = { room: string; event: string; payload: any; revision: number | undefined; committedState: any; committedEntry: boolean };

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
          committedState: committed ? structuredClone(committed.state) : null,
          committedEntry: !!committed && committed.pending === null,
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

const OWNER = 'OPTIONAL_TRIGGER_SOCKET_OWNER';
const OPPONENT = 'OPTIONAL_TRIGGER_SOCKET_OPPONENT';
const SOURCE = 'OPTIONAL_TRIGGER_SOCKET_SOURCE';
const VICTIM = 'OPTIONAL_TRIGGER_SOCKET_DESTROY_VICTIM';
const ATTACKER = 'OPTIONAL_TRIGGER_SOCKET_ATTACKER';
const SAFE_DECK = 'OPTIONAL_TRIGGER_SOCKET_SAFE_DECK';

async function seedOptionalTriggerPending(): Promise<string> {
  const state = {
    players: [
      { id: OWNER, deck: [], hand: [], discard: [], stable: [SOURCE], nursery: [], field: [], action_points: 1 },
      { id: OPPONENT, deck: [], hand: [ATTACKER], discard: [], stable: [VICTIM], nursery: [], field: [], action_points: 1 },
    ],
    cards: {
      [SOURCE]: {
        id: SOURCE,
        type: 'upgrade',
        effects: [{
          trigger: 'on_opponent_play',
          optional: true,
          actions: [{
            kind: 'destroy',
            targets: { scope: 'opponent', zone: 'stable', quantity: { value: 1 }, filters: { card_group: 'any' } },
          }],
        }],
      },
      [VICTIM]: { id: VICTIM, type: 'basic_unicorn', effects: [] },
      [ATTACKER]: { id: ATTACKER, type: 'magic', effects: [] },
      [SAFE_DECK]: { id: SAFE_DECK, type: 'basic_unicorn', effects: [] },
    },
    turn: { currentPlayerId: OPPONENT, phase: 'action', has_drawn: true },
    deck: [SAFE_DECK],
    discard: [],
  };
  const created = await request(app).post('/api/game/test/create').send({ state });
  expect(created.status).toBe(200);
  const gameId = created.body.id as string;
  const played = await socket.trigger('play_card', { gameId, playerId: OPPONENT, cardId: ATTACKER });
  expect(played.ok).toBe(true);
  expect(played.pending).toMatchObject({
    kind: 'trigger_effect',
    trigger: 'on_opponent_play',
    optional: true,
    actorId: OWNER,
    sourceCardId: SOURCE,
  });
  expect(games.get(gameId)?.pending).toMatchObject({ kind: 'trigger_effect', optional: true, actorId: OWNER });
  // Discard setup broadcasts: the transaction assertions cover resolution only.
  io.broadcasts = [];
  return gameId;
}

beforeEach(() => {
  for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
  games.clear();
  io.broadcasts = [];
});

test('socket resolve_pending decline skips optional destroy and broadcasts only the committed decline', async () => {
  const gameId = await seedOptionalTriggerPending();
  const live = games.get(gameId)!;
  const beforeState = structuredClone(live.state);
  const beforeRevision = live.revision;
  io.broadcasts = [];

  const resolveSpy = jest.spyOn(executor, 'resolveEffect');
  const ack = await socket.trigger('resolve_pending', { gameId, playerId: OWNER, confirm: false });

  expect(ack.ok).toBe(true);
  expect(resolveSpy).not.toHaveBeenCalled();

  const committed = games.get(gameId)!;
  expect(committed).not.toBe(live);
  const committedOpponent = committed.state.players.find(player => player.id === OPPONENT)!;
  const originalOpponent = beforeState.players.find(player => player.id === OPPONENT)!;
  expect(committedOpponent.stable).toEqual(originalOpponent.stable);
  expect(committedOpponent.stable).toContain(VICTIM);
  expect(committedOpponent.discard).toEqual(originalOpponent.discard);
  expect(committed.pending).toBeNull();
  expect(committed.revision).toBe((beforeRevision ?? 0) + 1);
  expect(committed.logs).toEqual(expect.arrayContaining([
    expect.objectContaining({
      type: 'debug',
      details: expect.objectContaining({
        where: 'resolvePending.trigger_effect',
        event: 'optional_declined',
        sourceCardId: SOURCE,
      }),
    }),
  ]));

  expect(ack.state).toEqual(committed.state);
  expect(ack.pending).toBeNull();
  expect(ack.logs).toEqual(committed.logs.slice(-100));
  expect(io.broadcasts.map(({ event }) => event)).toEqual(['state_update', 'pending_update', 'logs_update']);
  expect(io.broadcasts.every(({ room }) => room === `game:${gameId}`)).toBe(true);
  expect(io.broadcasts.every(({ revision }) => revision === committed.revision)).toBe(true);
  expect(io.broadcasts.every(({ committedState }) => JSON.stringify(committedState) === JSON.stringify(committed.state))).toBe(true);
  expect(io.broadcasts[0].payload).toEqual(committed.state);
  expect(io.broadcasts[1].payload).toBeNull();
  expect(io.broadcasts[2].payload).toEqual(committed.logs.slice(-100));
});
afterEach(() => {
  for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
  games.clear();
  jest.restoreAllMocks();
});

test('socket optional trigger_effect confirm rolls back after destroy actually mutates the working copy', async () => {
  const gameId = await seedOptionalTriggerPending();
  const live = games.get(gameId)!;
  expect(live.pending).toMatchObject({ kind: 'trigger_effect', optional: true, actorId: OWNER, sourceCardId: SOURCE });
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
      if (destroyMutationObserved) throw new Error('injected socket failure after optional destroy mutation');
    }
    return result;
  });
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

  const ack = await socket.trigger('resolve_pending', { gameId, playerId: OWNER, confirm: true });

  expect(destroyMutationObserved).toBe(true);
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

test('socket optional trigger_effect confirm commits destroy and publishes only after commit', async () => {
  const gameId = await seedOptionalTriggerPending();
  const live = games.get(gameId)!;
  expect(live.pending).toMatchObject({ kind: 'trigger_effect', optional: true, actorId: OWNER, sourceCardId: SOURCE });
  const before = {
    state: structuredClone(live.state),
    pending: structuredClone(live.pending),
    logs: structuredClone(live.logs),
    revision: live.revision,
    pendingTimeout: live.pendingTimeout,
  };
  io.broadcasts = [];

  const originalResolveEffect = executor.resolveEffect;
  let workingSnapshot: any;
  const resolveSpy = jest.spyOn(executor, 'resolveEffect').mockImplementation(async (ctx, actor, sourceCardId, effect) => {
    const result = await originalResolveEffect(ctx, actor, sourceCardId, effect);
    if (sourceCardId === SOURCE) {
      const opponent = ctx.state.players.find(player => player.id === OPPONENT)!;
      if (!opponent.stable.includes(VICTIM) && opponent.discard.includes(VICTIM)) {
        workingSnapshot = {
          stable: [...opponent.stable],
          discard: [...opponent.discard],
          sameLiveEntry: games.get(gameId) === live,
          liveStateUnchanged: JSON.stringify(live.state) === JSON.stringify(before.state),
          livePendingUnchanged: JSON.stringify(live.pending) === JSON.stringify(before.pending),
          liveLogsUnchanged: JSON.stringify(live.logs) === JSON.stringify(before.logs),
          liveRevisionUnchanged: live.revision === before.revision,
          liveTimerUnchanged: live.pendingTimeout === before.pendingTimeout,
          broadcasts: structuredClone(io.broadcasts),
        };
      }
    }
    return result;
  });

  const ack = await socket.trigger('resolve_pending', { gameId, playerId: OWNER, confirm: true });

  expect(resolveSpy).toHaveBeenCalledTimes(1);
  expect(workingSnapshot).toEqual({
    stable: [],
    discard: [VICTIM],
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
  const committedOpponent = committed.state.players.find(player => player.id === OPPONENT)!;
  expect(committedOpponent.stable).not.toContain(VICTIM);
  expect(committedOpponent.discard).toContain(VICTIM);
  expect(committed.pending).toBeNull();
  expect(committed.revision).toBe((before.revision ?? 0) + 1);
  expect(ack.state).toEqual(committed.state);
  expect(ack.logs).toEqual(committed.logs.slice(-100));

  expect(io.broadcasts.map(({ event }) => event)).toEqual(['state_update', 'pending_update', 'logs_update']);
  expect(io.broadcasts.every(({ room }) => room === `game:${gameId}`)).toBe(true);
  expect(io.broadcasts.every(({ revision, committedEntry }) => revision === committed.revision && committedEntry)).toBe(true);
  expect(io.broadcasts.every(({ committedState }) => JSON.stringify(committedState) === JSON.stringify(committed.state))).toBe(true);
  expect(io.broadcasts[0].payload).toEqual(committed.state);
  expect(io.broadcasts[1].payload).toBeNull();
  expect(io.broadcasts[2].payload).toEqual(committed.logs.slice(-100));
});

