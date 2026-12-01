import express from 'express';
import request from 'supertest';
import gameRouter from '../src/routes/game';
import testHelpersRouter from '../src/routes/testHelpers';
import { games } from '../src/gameStore';
import { createPendingIdentity } from '../src/engine/gameTransaction';
import * as executor from '../src/engine/executor';

type Broadcast = { room: string; event: string; payload: any; revision: number | undefined };

class FakeIo {
  public broadcasts: Broadcast[] = [];

  to(room: string) {
    return {
      emit: (event: string, payload: any) => {
        const gameId = room.slice('game:'.length);
        this.broadcasts.push({ room, event, payload, revision: games.get(gameId)?.revision });
      },
    };
  }
}

const app = express();
app.use(express.json());
app.use('/api/game', testHelpersRouter);
app.use('/api/game', gameRouter);
const io = new FakeIo();
(app as any).set('io', io);

const OWNER = 'OPTIONAL_TRIGGER_OWNER';
const OPPONENT = 'OPTIONAL_TRIGGER_OPPONENT';
const SOURCE = 'OPTIONAL_TRIGGER_SOURCE';
const VICTIM = 'OPTIONAL_TRIGGER_DESTROY_VICTIM';
const SAFE_DECK = 'OPTIONAL_TRIGGER_SAFE_DECK';

async function seedOptionalTriggerPending(): Promise<string> {
  const state = {
    players: [
      { id: OWNER, deck: [], hand: [], discard: [], stable: [SOURCE], nursery: [], field: [], action_points: 1 },
      { id: OPPONENT, deck: [], hand: [], discard: [], stable: [VICTIM], nursery: [], field: [], action_points: 1 },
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
    optional: true,
    actorId: OWNER,
    sourceCardId: SOURCE,
    effectIdx: 0,
  } as any, live.revision ?? 0);
  live.pendingTimeout = setTimeout(() => undefined, 60_000);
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

test('REST optional trigger_effect confirm rolls back a destroy mutation when resolution fails', async () => {
  const gameId = await seedOptionalTriggerPending();
  const live = games.get(gameId)!;
  expect(live.pending).toMatchObject({ kind: 'trigger_effect', optional: true, actorId: OWNER });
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
      if (destroyMutationObserved) throw new Error('injected failure after optional destroy mutation');
    }
    return result;
  });
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

  const resolved = await request(app)
    .post(`/api/game/${gameId}/resolvePending`)
    .send({ byPlayerId: OWNER, confirm: true });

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

test('REST optional trigger_effect confirm commits destroy and publishes once after commit', async () => {
  const gameId = await seedOptionalTriggerPending();
  const live = games.get(gameId)!;
  expect(live.pending).toMatchObject({ kind: 'trigger_effect', optional: true, actorId: OWNER });
  const before = {
    state: structuredClone(live.state),
    pending: structuredClone(live.pending),
    logs: structuredClone(live.logs),
    revision: live.revision,
    pendingTimeout: live.pendingTimeout,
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
          liveTimerUnchanged: live.pendingTimeout === before.pendingTimeout,
          broadcasts: structuredClone(io.broadcasts),
        };
      }
    }
    return result;
  });

  try {
    const resolved = await request(app)
      .post(`/api/game/${gameId}/resolvePending`)
      .send({ byPlayerId: OWNER, confirm: true });

    expect(resolveSpy).toHaveBeenCalledTimes(1);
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
    expect(resolved.status).toBe(200);

    const committed = games.get(gameId)!;
    expect(committed).not.toBe(live);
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
    resolveSpy.mockRestore();
  }
});


test('REST optional trigger_effect decline skips destroy and publishes committed decline once', async () => {
  const gameId = await seedOptionalTriggerPending();
  const live = games.get(gameId)!;
  expect(live.pending).toMatchObject({ kind: 'trigger_effect', optional: true, actorId: OWNER });
  const beforeState = structuredClone(live.state);
  const beforeRevision = live.revision;
  io.broadcasts = [];

  const resolveSpy = jest.spyOn(executor, 'resolveEffect');
  const resolved = await request(app)
    .post(`/api/game/${gameId}/resolvePending`)
    .send({ byPlayerId: OWNER, confirm: false });

  expect(resolved.status).toBe(200);
  expect(resolveSpy).not.toHaveBeenCalled();

  const committed = games.get(gameId)!;
  expect(committed).not.toBe(live);
  const committedOpponent = committed.state.players.find(player => player.id === OPPONENT)!;
  expect(committedOpponent.stable).toEqual(beforeState.players.find(player => player.id === OPPONENT)!.stable);
  expect(committedOpponent.stable).toContain(VICTIM);
  expect(committedOpponent.discard).toEqual(beforeState.players.find(player => player.id === OPPONENT)!.discard);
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

  expect(io.broadcasts.map(({ event }) => event)).toEqual(['state_update', 'pending_update', 'logs_update']);
  expect(io.broadcasts.every(({ room }) => room === `game:${gameId}`)).toBe(true);
  expect(io.broadcasts.every(({ revision }) => revision === committed.revision)).toBe(true);
  expect(io.broadcasts[0].payload).toBe(committed.state);
  expect(io.broadcasts[1].payload).toBeNull();
  expect(io.broadcasts[2].payload).toEqual(committed.logs.slice(-100));
});
