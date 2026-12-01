import { EventBus } from '../src/engine/events';
import { createPendingIdentity, runGameTransaction } from '../src/engine/gameTransaction';
import { resolvePendingNow, closePending, schedulePendingResolution } from '../src/gameService';
import { GameEntry, games } from '../src/gameStore';
import { baseTurn, gameState, player } from './helpers/state';

const GAME_ID = 'resolve-pending-timer-lifecycle';
const OWNER = 'timer-owner';
const ACTOR = 'timer-actor';
const NEXT_OWNER = 'timer-next-owner';
const SOURCE = 'timer-source-card';
const NEXT_SOURCE = 'timer-next-source-card';

function makeEntry(withQueuedReaction = false): GameEntry {
  const state = gameState({
    players: [
      player({ id: ACTOR }),
      player({ id: OWNER }),
      ...(withQueuedReaction ? [player({ id: NEXT_OWNER })] : []),
    ],
    cards: {
      [SOURCE]: { id: SOURCE, type: 'upgrade', effects: [{ trigger: 'on_opponent_play', optional: true, actions: [] }] },
      [NEXT_SOURCE]: { id: NEXT_SOURCE, type: 'upgrade', effects: [{ trigger: 'on_opponent_play', optional: true, actions: [] }] },
    },
    turn: baseTurn(ACTOR),
  });
  const entry: GameEntry = {
    state,
    bus: new EventBus(),
    logs: [],
    pending: createPendingIdentity({
      kind: 'trigger_effect',
      trigger: 'on_opponent_play',
      actorId: OWNER,
      sourceCardId: SOURCE,
      effectIdx: 0,
      optional: true,
      expiresAt: Date.now() + 5_000,
    } as any, 0),
    pendingQueue: withQueuedReaction ? [{
      trigger: 'on_opponent_play',
      actorId: NEXT_OWNER,
      sourceCardId: NEXT_SOURCE,
      effectIdx: 0,
      optional: true,
    }] : [],
    revision: 0,
  };
  return entry;
}

beforeEach(() => {
  jest.useFakeTimers();
  games.clear();
});

afterEach(() => {
  for (const entry of games.values()) {
    if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
  }
  games.clear();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

test('successful resolve with no queued window cancels the old timer after commit', async () => {
  const entry = makeEntry();
  games.set(GAME_ID, entry);
  schedulePendingResolution(GAME_ID, 5_000);
  const oldHandle = entry.pendingTimeout;
  const oldRevision = entry.revision;

  const result = await resolvePendingNow(GAME_ID, { byPlayerId: OWNER, confirm: false });

  expect(result.ok).toBe(true);
  const committed = games.get(GAME_ID)!;
  expect(committed).not.toBe(entry);
  expect(committed.pending).toBeNull();
  expect(committed.pendingTimeout).toBeNull();
  expect(committed.pendingTimeout).not.toBe(oldHandle);
  expect(committed.revision).toBe(oldRevision! + 1);
  expect(jest.getTimerCount()).toBe(0);
});

test('failure after staged pending cancellation and queue mutations preserves live entry, timer, revision and publications', async () => {
  const entry = makeEntry(true);
  games.set(GAME_ID, entry);
  schedulePendingResolution(GAME_ID, 5_000);
  const oldHandle = entry.pendingTimeout;
  const pendingBefore = structuredClone(entry.pending);
  const queueBefore = structuredClone(entry.pendingQueue);
  const revisionBefore = entry.revision;
  const publications: unknown[] = [];

  await expect(runGameTransaction(GAME_ID, (work, transaction) => {
    closePending(work, transaction);
    const queued = work.pendingQueue!.shift()!;
    work.pendingQueue!.push({ ...queued, actorId: ACTOR });
    transaction.stagePublish(() => publications.push('published'));
    throw new Error('injected failure after staged cancellation and queue mutation');
  })).rejects.toThrow('injected failure after staged cancellation and queue mutation');

  expect(games.get(GAME_ID)).toBe(entry);
  expect(entry.pending).toEqual(pendingBefore);
  expect(entry.pendingQueue).toEqual(queueBefore);
  expect(entry.revision).toBe(revisionBefore);
  expect(entry.pendingTimeout).toBe(oldHandle);
  expect(jest.getTimerCount()).toBe(1);
  expect(publications).toEqual([]);
});

test('resolving into a queued reaction cancels old timer and installs exactly one new timer', async () => {
  const entry = makeEntry(true);
  games.set(GAME_ID, entry);
  schedulePendingResolution(GAME_ID, 5_000);
  const oldHandle = entry.pendingTimeout;
  const setTimeoutSpy = jest.spyOn(global, 'setTimeout');

  const result = await resolvePendingNow(GAME_ID, { byPlayerId: OWNER, confirm: false });

  expect(result.ok).toBe(true);
  const committed = games.get(GAME_ID)!;
  expect(committed.pending).toMatchObject({ kind: 'trigger_effect', actorId: NEXT_OWNER, sourceCardId: NEXT_SOURCE });
  expect(committed.pendingTimeout).toBeDefined();
  expect(committed.pendingTimeout).not.toBe(oldHandle);
  expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(1);
});
