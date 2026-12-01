import express from 'express';
import request from 'supertest';
import gameRouter from '../src/routes/game';
import testHelpersRouter from '../src/routes/testHelpers';
import { games } from '../src/gameStore';
import * as executor from '../src/engine/executor';

type Broadcast = {
  room: string;
  event: string;
  payload: any;
  revision: number | undefined;
  committedEntry: boolean;
};

class FakeIo {
  broadcasts: Broadcast[] = [];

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
        });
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

const OWNER = 'ARCH_TX_OWNER';
const ATTACKER = 'ARCH_TX_ATTACKER';
const ARCH = 'ARCH_TX_ARCHANGEL';
const SPARE = 'ARCH_TX_SPARE';
const SMASH = 'ARCH_TX_SMASH';
const KEEP = 'ARCH_TX_KEEP';
const EXTRA = 'ARCH_TX_EXTRA';

function stateWithArchangel() {
  const cards: Record<string, any> = {
    [ARCH]: {
      id: ARCH,
      type: 'ultimate_unicorn',
      name: 'Archangel transaction fixture',
      effects: [{
        trigger: 'on_would_be_destroyed_or_sacrificed',
        optional: true,
        actions: [
          { kind: 'discard', target: { scope: 'self', zone: 'hand', quantity: { value: 1 } } },
          { kind: 'prevent', prevented_action: 'destroy_or_sacrifice' },
        ],
      }],
    },
    [SPARE]: { id: SPARE, type: 'basic_unicorn', name: 'Spare', effects: [] },
    [SMASH]: {
      id: SMASH,
      type: 'magic',
      name: 'Smash',
      effects: [{
        trigger: 'on_play',
        actions: [{
          kind: 'destroy',
          targets: { scope: 'opponent', zone: 'stable', quantity: { value: 1 }, filters: { card_group: 'any' } },
        }],
      }],
    },
    [KEEP]: { id: KEEP, type: 'upgrade', name: 'Keep', effects: [] },
    [EXTRA]: { id: EXTRA, type: 'upgrade', name: 'Extra', effects: [] },
    ARCH_TX_DECK: { id: 'ARCH_TX_DECK', type: 'basic_unicorn', effects: [] },
  };
  return {
    players: [
      { id: OWNER, deck: [], hand: [KEEP, EXTRA], discard: [], stable: [ARCH, SPARE], nursery: [], field: [], action_points: 1 },
      { id: ATTACKER, deck: [], hand: [SMASH], discard: [], stable: [], nursery: [], field: [], action_points: 1 },
    ],
    cards,
    turn: { currentPlayerId: ATTACKER, phase: 'action', has_drawn: true },
    deck: ['ARCH_TX_DECK'],
    discard: [],
    nursery: [],
  };
}

async function openArchangelChoice(): Promise<string> {
  const created = await request(app).post('/api/game/test/create').send({ state: stateWithArchangel() });
  expect(created.status).toBe(200);
  const gameId = created.body.id as string;

  const played = await request(app).post(`/api/game/${gameId}/play`).send({ cardId: SMASH, targets: [ARCH] });
  expect(played.status).toBe(200);
  expect(played.body.pending).toMatchObject({ kind: 'play', actorId: ATTACKER, cardId: SMASH });

  // Resolve the play window through the same REST resolver; the destroy opens the real Archangel choice.
  const resolvedPlay = await request(app).post(`/api/game/${gameId}/resolvePending`).send({ byPlayerId: ATTACKER });
  expect(resolvedPlay.status).toBe(200);
  const pending = games.get(gameId)!.pending as any;
  expect(pending).toMatchObject({
    kind: 'await_choice',
    purpose: 'archangel_prevent',
    chooserId: OWNER,
    actorId: ATTACKER,
    sourceCardId: ARCH,
    deferred: { zone: 'stable', cardId: ARCH, kind: 'destroy' },
  });
  expect(pending.options).toEqual([KEEP, EXTRA]);
  return gameId;
}

function snapshot(live: any) {
  return {
    state: structuredClone(live.state),
    pending: structuredClone(live.pending),
    logs: structuredClone(live.logs),
    revision: live.revision,
    pendingTimeout: live.pendingTimeout,
  };
}

function expectCommittedBroadcasts(gameId: string, committed: any) {
  expect(io.broadcasts.map(({ event }) => event)).toEqual(['state_update', 'pending_update', 'logs_update']);
  expect(io.broadcasts.every(({ room }) => room === `game:${gameId}`)).toBe(true);
  expect(io.broadcasts.every(({ revision, committedEntry }) => revision === committed.revision && committedEntry)).toBe(true);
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

test('REST Archangel decline rolls back after deferred destroy actually mutates the working copy', async () => {
  const gameId = await openArchangelChoice();
  const live = games.get(gameId)!;
  const before = snapshot(live);
  io.broadcasts = [];

  const original = executor.completeDeferredDestroy;
  let destroyObserved = false;
  jest.spyOn(executor, 'completeDeferredDestroy').mockImplementation(async (ctx, owner, zone, cardId, kind) => {
    await original(ctx, owner, zone, cardId, kind);
    destroyObserved = cardId === ARCH && !owner.stable.includes(ARCH) && owner.discard.includes(ARCH);
    if (destroyObserved) throw new Error('injected failure after deferred Archangel destroy');
  });
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

  const response = await request(app).post(`/api/game/${gameId}/resolvePending`).send({ decline: true, byPlayerId: OWNER });

  expect(destroyObserved).toBe(true);
  expect(response.status).toBe(500);
  expect(consoleError).toHaveBeenCalled();
  expect(games.get(gameId)).toBe(live);
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(live.pendingTimeout).toBe(before.pendingTimeout);
  expect(io.broadcasts).toEqual([]);
});

test('REST Archangel decline commits deferred destroy once and publishes after commit', async () => {
  const gameId = await openArchangelChoice();
  const live = games.get(gameId)!;
  const before = snapshot(live);
  io.broadcasts = [];

  const original = executor.completeDeferredDestroy;
  let workingSnapshot: any;
  jest.spyOn(executor, 'completeDeferredDestroy').mockImplementation(async (ctx, owner, zone, cardId, kind) => {
    await original(ctx, owner, zone, cardId, kind);
    if (cardId === ARCH) {
      workingSnapshot = {
        stable: [...owner.stable],
        discard: [...owner.discard],
        sameLiveEntry: games.get(gameId) === live,
        liveStateUnchanged: JSON.stringify(live.state) === JSON.stringify(before.state),
        livePendingUnchanged: JSON.stringify(live.pending) === JSON.stringify(before.pending),
        liveLogsUnchanged: JSON.stringify(live.logs) === JSON.stringify(before.logs),
        liveRevisionUnchanged: live.revision === before.revision,
        liveTimerUnchanged: live.pendingTimeout === before.pendingTimeout,
        broadcasts: structuredClone(io.broadcasts),
      };
    }
  });

  const response = await request(app).post(`/api/game/${gameId}/resolvePending`).send({ decline: true, byPlayerId: OWNER });

  expect(workingSnapshot).toMatchObject({
    stable: [SPARE],
    discard: [ARCH],
    sameLiveEntry: true,
    liveStateUnchanged: true,
    livePendingUnchanged: true,
    liveLogsUnchanged: true,
    liveRevisionUnchanged: true,
    liveTimerUnchanged: true,
    broadcasts: [],
  });
  expect(response.status).toBe(200);
  const committed = games.get(gameId)!;
  expect(committed).not.toBe(live);
  const owner = committed.state.players.find(player => player.id === OWNER)!;
  expect(owner.stable).toEqual([SPARE]);
  expect(owner.discard.filter((card: string) => card === ARCH)).toHaveLength(1);
  expect(owner.hand).toEqual([KEEP, EXTRA]);
  expect(committed.pending).toBeNull();
  expect(committed.revision).toBe((before.revision ?? 0) + 1);
  expect(response.body).toEqual(committed.state);
  expectCommittedBroadcasts(gameId, committed);
});

test('REST Archangel card choice rolls back after the selected card actually moves to discard', async () => {
  const gameId = await openArchangelChoice();
  const live = games.get(gameId)!;
  const before = snapshot(live);
  io.broadcasts = [];

  const originalStructuredClone = structuredClone;
  let discardObserved = false;
  let keepPushCalls = 0;
  let matchingWorkingDiscardPushCalls = 0;
  jest.spyOn(globalThis, 'structuredClone').mockImplementation(((value: any, options?: any) => {
    const cloned = originalStructuredClone(value, options);
    const owner = cloned?.state?.players?.find((player: any) => player.id === OWNER);
    if (owner?.discard && owner.hand?.includes(KEEP)) {
      const originalDiscardPush = owner.discard.push;
      owner.discard.push = function (...items: any[]) {
        const result = originalDiscardPush.apply(this, items);
        if (items.includes(KEEP)) {
          keepPushCalls += 1;
          matchingWorkingDiscardPushCalls += 1;
          discardObserved = true;
          delete this.push;
          throw new Error('injected failure after Archangel replacement card discard');
        }
        return result;
      };
    }
    return cloned;
  }) as typeof structuredClone);
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

  const response = await request(app)
    .post(`/api/game/${gameId}/resolvePending`)
    .send({ cardId: KEEP, byPlayerId: OWNER });

  expect({ responseStatus: response.status, discardObserved, keepPushCalls, matchingWorkingDiscardPushCalls }).toEqual({
    responseStatus: 500,
    discardObserved: true,
    keepPushCalls: 1,
    matchingWorkingDiscardPushCalls: 1,
  });
  expect(consoleError).toHaveBeenCalled();
  expect(games.get(gameId)).toBe(live);
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(live.pendingTimeout).toBe(before.pendingTimeout);
  expect(io.broadcasts).toEqual([]);
});

test('REST Archangel card choice commits replacement discard once and publishes after commit', async () => {
  const gameId = await openArchangelChoice();
  const live = games.get(gameId)!;
  const before = snapshot(live);
  io.broadcasts = [];

  const originalStructuredClone = structuredClone;
  let workingSnapshot: any;
  let keepPushCalls = 0;
  let matchingWorkingDiscardPushCalls = 0;
  jest.spyOn(globalThis, 'structuredClone').mockImplementation(((value: any, options?: any) => {
    const cloned = originalStructuredClone(value, options);
    const owner = cloned?.state?.players?.find((player: any) => player.id === OWNER);
    if (owner?.discard && owner.hand?.includes(KEEP)) {
      const originalDiscardPush = owner.discard.push;
      owner.discard.push = function (...items: any[]) {
        const result = originalDiscardPush.apply(this, items);
        if (items.includes(KEEP)) {
          keepPushCalls += 1;
          matchingWorkingDiscardPushCalls += 1;
          workingSnapshot = {
            discard: [...this],
            sameLiveEntry: games.get(gameId) === live,
            liveStateUnchanged: JSON.stringify(live.state) === JSON.stringify(before.state),
            livePendingUnchanged: JSON.stringify(live.pending) === JSON.stringify(before.pending),
            liveLogsUnchanged: JSON.stringify(live.logs) === JSON.stringify(before.logs),
            liveRevisionUnchanged: live.revision === before.revision,
            liveTimerUnchanged: live.pendingTimeout === before.pendingTimeout,
            broadcasts: originalStructuredClone(io.broadcasts),
          };
          delete this.push;
        }
        return result;
      };
    }
    return cloned;
  }) as typeof structuredClone);

  const response = await request(app)
    .post(`/api/game/${gameId}/resolvePending`)
    .send({ cardId: KEEP, byPlayerId: OWNER });

  expect({ responseStatus: response.status, keepPushCalls, matchingWorkingDiscardPushCalls, workingSnapshot }).toMatchObject({
    responseStatus: 200,
    keepPushCalls: 1,
    matchingWorkingDiscardPushCalls: 1,
    workingSnapshot: {
      discard: [KEEP],
      sameLiveEntry: true,
      liveStateUnchanged: true,
      livePendingUnchanged: true,
      liveLogsUnchanged: true,
      liveRevisionUnchanged: true,
      liveTimerUnchanged: true,
      broadcasts: [],
    },
  });
  expect(response.status).toBe(200);
  const committed = games.get(gameId)!;
  expect(committed).not.toBe(live);
  const owner = committed.state.players.find(player => player.id === OWNER)!;
  expect(owner.stable).toContain(ARCH);
  expect(owner.discard.filter((card: string) => card === KEEP)).toHaveLength(1);
  expect(owner.hand).toEqual([EXTRA]);
  expect(committed.pending).toBeNull();
  expect(committed.revision).toBe((before.revision ?? 0) + 1);
  expect(response.body).toEqual(committed.state);
  expectCommittedBroadcasts(gameId, committed);
});
