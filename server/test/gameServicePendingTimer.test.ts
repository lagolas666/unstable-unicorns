import { closePending, schedulePendingResolution } from '../src/gameService';
import { GameEntry, games } from '../src/gameStore';
import { createPendingIdentity, runGameTransaction } from '../src/engine/gameTransaction';
import { EventBus } from '../src/engine/events';
import { baseTurn, gameState, player } from './helpers/state';

type CapturedTimeout = { callback: (...args: any[]) => void; handle: any };

function makeEntry(): GameEntry {
  return {
    state: gameState({
      players: [player({ id: 'timer-player' })],
      cards: {},
      turn: baseTurn('timer-player'),
    }),
    bus: new EventBus(),
    logs: [],
    pending: createPendingIdentity({
      kind: 'await_choice',
      purpose: 'timer-test',
      actorId: 'timer-player',
      chooserId: 'timer-player',
      options: [],
      expiresAt: Date.now() + 5_000,
    } as any, 0),
  };
}

let captured: CapturedTimeout[];
let nativeSetTimeout: typeof global.setTimeout;

beforeEach(() => {
  jest.useFakeTimers();
  captured = [];
  nativeSetTimeout = global.setTimeout;
  jest.spyOn(global, 'setTimeout').mockImplementation(((callback: (...args: any[]) => void, ...args: any[]) => {
    const handle = nativeSetTimeout(callback, ...args);
    captured.push({ callback, handle });
    return handle;
  }) as typeof global.setTimeout);
});

afterEach(() => {
  jest.restoreAllMocks();
  games.clear();
  jest.useRealTimers();
});

test('transaction rollback leaves the committed live timer untouched', async () => {
  const entry = makeEntry();
  games.set('timer-rollback', entry);
  schedulePendingResolution('timer-rollback', 5_000);
  const oldHandle = entry.pendingTimeout;
  const oldDeadline = (entry.pending as any)?.expiresAt;

  await expect(runGameTransaction('timer-rollback', (work, tx) => {
    work.pending = { ...work.pending!, purpose: 'rolled-back' } as any;
    schedulePendingResolution('timer-rollback', 9_000, tx);
    throw new Error('rollback');
  })).rejects.toThrow('rollback');

  expect(games.get('timer-rollback')).toBe(entry);
  expect(entry.pendingTimeout).toBe(oldHandle);
  expect((entry.pending as any)?.expiresAt).toBe(oldDeadline);
  expect(jest.getTimerCount()).toBe(1);
});

test('commit replaces timer using the committed absolute expiresAt deadline', async () => {
  const entry = makeEntry();
  games.set('timer-commit', entry);
  schedulePendingResolution('timer-commit', 5_000);
  const oldHandle = entry.pendingTimeout;

  await runGameTransaction('timer-commit', (work, tx) => {
    work.pending = { ...work.pending!, purpose: 'committed' } as any;
    schedulePendingResolution('timer-commit', 9_000, tx);
  });

  const committed = games.get('timer-commit')!;
  const deadline = (committed.pending as any).expiresAt as number;
  expect(deadline).toBe(Date.now() + 9_000);
  expect(committed.pendingTimeout).not.toBe(oldHandle);
  expect(jest.getTimerCount()).toBe(1);
  jest.advanceTimersByTime(8_999);
  expect(jest.getTimerCount()).toBe(1);
  jest.advanceTimersByTime(1);
  await Promise.resolve();
  expect(jest.getTimerCount()).toBe(0);
});

test('closing a pending window cancels its currently installed timer', async () => {
  const entry = makeEntry();
  games.set('timer-close', entry);
  schedulePendingResolution('timer-close', 5_000);
  const oldHandle = entry.pendingTimeout;

  await runGameTransaction('timer-close', (work, tx) => {
    closePending(work, tx);
  });

  const committed = games.get('timer-close')!;
  expect(committed.pending).toBeNull();
  expect(committed.pendingTimeout).toBeNull();
  expect(committed.pendingTimeout).not.toBe(oldHandle);
  expect(jest.getTimerCount()).toBe(0);
});

test('hand-limit timeout leaves its pending window open for manual resolution', async () => {
  const entry = makeEntry();
  entry.pending = createPendingIdentity({
    kind: 'await_choice',
    purpose: 'hand_limit',
    actorId: 'timer-player',
    chooserId: 'timer-player',
    options: [],
    expiresAt: Date.now() + 5_000,
  } as any, 0);
  games.set('timer-hand-limit', entry);
  schedulePendingResolution('timer-hand-limit', 5_000);
  await jest.advanceTimersByTimeAsync(5_000);
  expect(games.get('timer-hand-limit')!.pending).toMatchObject({ purpose: 'hand_limit', status: 'open' });
  expect(jest.getTimerCount()).toBe(0);
});

test.each(['replace', 'close-and-reopen'] as const)('stale callback cannot resolve a newer window after %s', async mode => {
  const entry = makeEntry();
  games.set(`timer-stale-${mode}`, entry);
  schedulePendingResolution(`timer-stale-${mode}`, 5_000);
  const oldCallback = captured[0].callback;

  await runGameTransaction(`timer-stale-${mode}`, (work, tx) => {
    if (mode === 'close-and-reopen') closePending(work, tx);
    work.pending = {
      ...makeEntry().pending!,
      purpose: 'new-window',
      expiresAt: Date.now() + 10_000,
    } as any;
    schedulePendingResolution(`timer-stale-${mode}`, 10_000, tx);
  });
  const committed = games.get(`timer-stale-${mode}`)!;
  const pendingBefore = structuredClone(committed.pending);
  const logsBefore = structuredClone(committed.logs);

  await oldCallback();

  expect(games.get(`timer-stale-${mode}`)).toBe(committed);
  expect(committed.pending).toEqual(pendingBefore);
  expect(committed.logs).toEqual(logsBefore);
  expect(jest.getTimerCount()).toBe(1);
});
