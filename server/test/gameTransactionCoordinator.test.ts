import { games, GameEntry, getGameGeneration } from '../src/gameStore';
import { EventBus, GameEvent } from '../src/engine/events';
import {
  claimPending,
  createPendingIdentity,
  isCurrentPendingLease,
  PendingClaim,
  requirePendingClaim,
  runGameTransaction,
  StalePendingError,
} from '../src/engine/gameTransaction';
import { baseTurn, gameState, player } from './helpers/state';

const event: GameEvent = {
  type: 'phase_started',
  phase: 'action',
  player: { id: 'coordinator-player' },
};

function makeEntry(): GameEntry {
  return {
    state: gameState({ players: [player({ id: 'coordinator-player' })], cards: {}, turn: baseTurn('coordinator-player'), deck: ['top'] }),
    bus: new EventBus(),
    logs: [],
    pending: null,
  };
}

function withPending(entry: GameEntry, revision = 0) {
  entry.revision = revision;
  entry.pending = createPendingIdentity({ kind: 'play', actorId: 'coordinator-player', cardId: 'play-card' }, revision);
  return entry;
}

function claimFor(entry: GameEntry, gameId: string): PendingClaim {
  const pending = entry.pending!;
  return { gameId, pendingId: pending.pendingId!, revision: pending.revision! };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

beforeEach(() => games.clear());
afterEach(() => games.clear());

test('manual и timeout claim конкурируют атомарно: ровно один получает resolving lease', async () => {
  const live = withPending(makeEntry());
  games.set('claim-race', live);
  const claim = claimFor(live, 'claim-race');

  const [manual, timeout] = await Promise.all([claimPending(claim), claimPending(claim)]);
  const winners = [manual, timeout].filter(result => result.claimed);
  const losers = [manual, timeout].filter(result => !result.claimed);

  expect(winners).toHaveLength(1);
  expect(losers).toEqual([{ claimed: false, reason: 'stale_pending' }]);
  expect(games.get('claim-race')?.pending?.status).toBe('resolving');
  const winner = winners[0];
  expect(isCurrentPendingLease('claim-race', claim.pendingId, claim.revision, winner.lease)).toBe(true);
  await expect(requirePendingClaim(claim)).rejects.toBeInstanceOf(StalePendingError);
});

test('transactions одной игры сериализуются, не блокируя другую игру', async () => {
  games.set('serial-a', makeEntry());
  games.set('serial-b', makeEntry());
  const entered = deferred();
  const release = deferred();
  const order: string[] = [];

  const first = runGameTransaction('serial-a', async work => {
    order.push('a1-start');
    entered.resolve();
    await release.promise;
    work.state.deck!.push('first-commit');
    order.push('a1-end');
  });
  await entered.promise;
  const second = runGameTransaction('serial-a', work => {
    order.push('a2');
    expect(work.state.deck).toEqual(['top', 'first-commit']);
  });
  await runGameTransaction('serial-b', () => { order.push('b'); });

  expect(order).toEqual(['a1-start', 'b']);
  release.resolve();
  await Promise.all([first, second]);
  expect(order).toEqual(['a1-start', 'b', 'a1-end', 'a2']);
});

test.each(['set', 'delete', 'clear'] as const)('external games.%s инвалидирует transaction lease без публикации', async mutation => {
  const live = makeEntry();
  games.set('transaction-lease', live);
  const listener = jest.fn();
  live.bus.on(listener);
  const started = deferred();
  const release = deferred();
  const transaction = runGameTransaction('transaction-lease', async work => {
    work.state.deck!.push('working-copy');
    work.bus.emit(event);
    started.resolve();
    await release.promise;
  });
  await started.promise;

  const replacement = makeEntry();
  replacement.state.deck = ['external'];
  if (mutation === 'set') games.set('transaction-lease', replacement);
  if (mutation === 'delete') games.delete('transaction-lease');
  if (mutation === 'clear') games.clear();
  release.resolve();

  await expect(transaction).rejects.toBeInstanceOf(StalePendingError);
  expect(listener).not.toHaveBeenCalled();
  if (mutation === 'set') expect(games.get('transaction-lease')).toBe(replacement);
  else expect(games.has('transaction-lease')).toBe(false);
  expect(live.state.deck).toEqual(['top']);
});

test.each(['set', 'delete', 'clear'] as const)('games.%s инвалидирует ранее выданный pending lease', async mutation => {
  const live = withPending(makeEntry());
  games.set('pending-lease', live);
  const claim = claimFor(live, 'pending-lease');
  const result = await claimPending(claim);
  expect(result.claimed).toBe(true);
  if (!result.claimed) throw new Error('expected the first pending claim to win');
  expect(isCurrentPendingLease('pending-lease', claim.pendingId, claim.revision, result.lease)).toBe(true);

  const generationBefore = getGameGeneration('pending-lease');
  if (mutation === 'set') games.set('pending-lease', makeEntry());
  if (mutation === 'delete') games.delete('pending-lease');
  if (mutation === 'clear') games.clear();

  expect(getGameGeneration('pending-lease')).toBeGreaterThan(generationBefore);
  expect(isCurrentPendingLease('pending-lease', claim.pendingId, claim.revision, result.lease)).toBe(false);
  await expect(claimPending(claim)).resolves.toEqual({ claimed: false, reason: 'stale_pending' });
});

test('каждый успешный transaction повышает revision и синхронно маркирует новое pending', async () => {
  games.set('revision', makeEntry());

  await runGameTransaction('revision', work => {
    work.pending = { kind: 'play', actorId: 'coordinator-player', cardId: 'first-play' };
  });
  const first = games.get('revision')!;
  expect(first.revision).toBe(1);
  expect(first.pending).toMatchObject({ revision: 1, status: 'open', kind: 'play' });
  expect(first.pending?.pendingId).toEqual(expect.any(String));

  const oldClaim = claimFor(first, 'revision');
  await runGameTransaction('revision', work => { work.state.deck!.push('second'); });
  const second = games.get('revision')!;
  expect(second.revision).toBe(2);
  expect(second.pending).toMatchObject({ pendingId: oldClaim.pendingId, revision: 2, status: 'open' });
  await expect(claimPending(oldClaim)).resolves.toEqual({ claimed: false, reason: 'stale_pending' });
  expect(isCurrentPendingLease('revision', oldClaim.pendingId, oldClaim.revision, getGameGeneration('revision'))).toBe(false);
});

test('transaction публикует событие только после commit и listener видит новую revision и state', async () => {
  const live = makeEntry();
  games.set('publish-order', live);
  const observations: unknown[] = [];
  live.bus.on(received => observations.push({
    received,
    entry: games.get('publish-order'),
    revision: games.get('publish-order')?.revision,
    deck: games.get('publish-order')?.state.deck,
  }));

  await runGameTransaction('publish-order', work => {
    work.state.deck!.push('committed');
    work.bus.emit(event);
    expect(observations).toEqual([]);
  });

  expect(observations).toEqual([{
    received: event,
    entry: games.get('publish-order'),
    revision: 1,
    deck: ['top', 'committed'],
  }]);
  expect(games.get('publish-order')).not.toBe(live);
});

test('ошибка operation отбрасывает working copy, revision и буфер событий', async () => {
  const live = makeEntry();
  games.set('rollback', live);
  const listener = jest.fn();
  live.bus.on(listener);

  await expect(runGameTransaction('rollback', work => {
    work.state.deck!.pop();
    work.logs.push({ t: 1, type: 'debug' });
    work.bus.emit(event);
    throw new Error('operation failed');
  })).rejects.toThrow('operation failed');

  expect(games.get('rollback')).toBe(live);
  expect(live.state.deck).toEqual(['top']);
  expect(live.logs).toEqual([]);
  expect(live.revision).toBeUndefined();
  expect(listener).not.toHaveBeenCalled();
});
