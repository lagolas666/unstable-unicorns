import { games, GameEntry } from '../src/gameStore';
import { EventBus, GameEvent } from '../src/engine/events';
import { StalePendingError } from '../src/engine/gameTransaction';
import { createGame, play, resolvePending } from './helpers/api';
import { baseTurn, gameState, player, unicorn } from './helpers/state';

afterEach(() => {
  for (const entry of games.values()) {
    if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
  }
  games.clear();
});

test('reachable pre-draw window keeps a V1 JSON envelope and resumes exactly once', async () => {
  const actor = 'v2-actor';
  const watcher = 'v2-watcher';
  const spell = 'v2-spell';
  const reaction = 'v2-reaction';
  const top = 'v2-top';
  const state = gameState({
    players: [player({ id: actor, hand: [spell] }), player({ id: watcher, stable: [reaction] })],
    cards: {
      [spell]: { id: spell, type: 'magic', effects: [{ trigger: 'on_play', actions: [
        { kind: 'draw', targets: { scope: 'self', zone: 'deck', quantity: { value: 1 } } },
      ] }] },
      [reaction]: { id: reaction, type: 'upgrade', effects: [{ trigger: 'on_opponent_would_draw', optional: true, actions: [] }] },
      [top]: unicorn(top),
    },
    turn: baseTurn(actor),
    deck: [top],
  });
  const id = await createGame(state);
  let result = await play(id, spell);
  if (result.body?.pending?.kind === 'play') result = await resolvePending(id, { byPlayerId: actor });
  expect(result.status).toBe(200);
  const entry = games.get(id)!;
  expect(entry.pending).toMatchObject({ kind: 'trigger_effect', trigger: 'on_opponent_would_draw', actorId: watcher, status: 'open' });
  expect(entry.state.deck).toEqual([top]);
  expect(entry.state.players.find(candidate => candidate.id === actor)!.hand).not.toContain(top);
  const continuation = JSON.parse(JSON.stringify(entry.continuation));
  expect(Object.keys(continuation).sort()).toEqual(['frames', 'version']);
  expect(continuation.version).toBe(1);
  expect(Array.isArray(continuation.frames)).toBe(true);

  const opened = games.get(id)!;
  const window = opened.pending as any;
  expect(window.pendingId).toEqual(expect.any(String));
  expect(window.revision).toBe(opened.revision);
  expect(window.status).toBe('open');
  const resolved = await resolvePending(id, { byPlayerId: watcher, confirm: true });
  expect(resolved.status).toBe(200);
  let committed = games.get(id)!;
  expect(committed.pending).toBeNull();
  expect(committed.state.players.find(candidate => candidate.id === actor)!.hand.filter(cardId => cardId === top)).toHaveLength(1);
  expect(committed.state.deck).toEqual([]);
  const stateAfterResolve = structuredClone(committed.state);
  const logsAfterResolve = structuredClone(committed.logs);
  const duplicateResolve = await resolvePending(id, { byPlayerId: watcher, confirm: true });
  expect(duplicateResolve.status).toBe(400);
  committed = games.get(id)!;
  expect(committed.state).toEqual(stateAfterResolve);
  expect(committed.logs).toEqual(logsAfterResolve);
  expect(committed.state.players.find(candidate => candidate.id === actor)!.hand.filter(cardId => cardId === top)).toHaveLength(1);
});

type Transaction = <T>(gameId: string, operation: (entry: GameEntry) => Promise<T> | T) => Promise<T>;
const transaction: Transaction = (...args) => require('../src/engine/gameTransaction').runGameTransaction(...args);
const event: GameEvent = { type: 'phase_started', phase: 'action', player: { id: 'actor' } };

function entry(): GameEntry {
  return {
    state: gameState({ players: [player({ id: 'actor' })], cards: {}, turn: baseTurn('actor'), deck: ['card'] }),
    bus: new EventBus(), logs: [], pending: null,
    pendingQueue: [], continuation: { version: 1, frames: [] },
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

test('transaction commit публикует события после замены entry', async () => {
  const live = entry();
  const handle = setTimeout(() => {}, 60000);
  live.pendingTimeout = handle;
  games.set('tx', live);
  const observed: unknown[] = [];
  live.bus.on(e => observed.push([e, games.get('tx')?.state.deck?.slice()]));
  const result = await transaction('tx', work => {
    expect(work).not.toBe(live);
    expect(work.state).not.toBe(live.state);
    expect(work.pendingTimeout).toBe(handle);
    work.state.deck!.pop();
    work.logs.push({ t: 1, type: 'debug' });
    work.bus.emit(event);
    expect(observed).toEqual([]);
    expect(live.state.deck).toEqual(['card']);
    return 42;
  });
  expect(result).toBe(42);
  expect(games.get('tx')).not.toBe(live);
  expect(games.get('tx')?.pendingTimeout).toBe(handle);
  expect(games.get('tx')?.bus).toBe(live.bus);
  expect(games.get('tx')?.logs).toHaveLength(1);
  expect(observed).toEqual([[event, []]]);
});

test('transaction throw откатывает все данные и не публикует события', async () => {
  const live = entry();
  games.set('tx', live);
  const listener = jest.fn();
  live.bus.on(listener);
  await expect(transaction('tx', work => {
    work.state.deck!.pop();
    work.logs.push({ t: 1, type: 'debug' });
    work.pending = { kind: 'play', actorId: 'actor', cardId: 'card' };
    work.pendingQueue!.push({ trigger: 'x', actorId: 'actor', sourceCardId: 'x', effectIdx: 0 });
    work.continuation!.frames.push('changed');
    work.bus.emit(event);
    throw new Error('rollback');
  })).rejects.toThrow('rollback');
  expect(games.get('tx')).toBe(live);
  expect(live.state.deck).toEqual(['card']);
  expect(live.logs).toEqual([]);
  expect(live.pending).toBeNull();
  expect(live.pendingQueue).toEqual([]);
  expect(live.continuation?.frames).toEqual([]);
  expect(listener).not.toHaveBeenCalled();
});

test('transaction сериализует одну игру, но не блокирует другую', async () => {
  games.set('a', entry());
  games.set('b', entry());
  const entered = deferred();
  const release = deferred();
  const order: string[] = [];
  const first = transaction('a', async work => {
    order.push('a1-start');
    entered.resolve();
    await release.promise;
    work.state.deck!.push('first');
    order.push('a1-end');
  });
  await entered.promise;
  const second = transaction('a', work => {
    order.push('a2');
    expect(work.state.deck).toEqual(['card', 'first']);
  });
  await transaction('b', () => { order.push('b'); });
  expect(order).toEqual(['a1-start', 'b']);
  release.resolve();
  await Promise.all([first, second]);
  expect(order).toEqual(['a1-start', 'b', 'a1-end', 'a2']);
});

test('transaction не затирает внешнюю замену записи и не публикует события', async () => {
  const live = entry();
  games.set('tx', live);
  const listener = jest.fn();
  live.bus.on(listener);
  const entered = deferred();
  const release = deferred();
  const running = transaction('tx', async work => {
    work.state.deck!.pop();
    work.bus.emit(event);
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const replacement = entry();
  replacement.state.deck = ['external'];
  games.set('tx', replacement);
  release.resolve();
  await expect(running).rejects.toBeInstanceOf(StalePendingError);
  expect(games.get('tx')).toBe(replacement);
  expect(replacement.state.deck).toEqual(['external']);
  expect(listener).not.toHaveBeenCalled();
});

test('transaction при ошибке публикации сохраняет commit и уже выданные события', async () => {
  const live = entry();
  games.set('tx', live);
  const observed: GameEvent[] = [];
  live.bus.on(e => { observed.push(e); throw new Error('listener failed'); });
  await transaction('tx', work => {
    work.state.deck!.pop();
    work.bus.emit(event);
    work.bus.emit(event);
  });
  expect(games.get('tx')).not.toBe(live);
  expect(games.get('tx')!.state.deck).toEqual([]);
  expect(observed).toEqual([event, event]);
  await expect(transaction('tx', () => 'unlocked')).resolves.toBe('unlocked');
});

test('transaction переносит timeout handle в рабочую копию', async () => {
  const live = entry();
  const handle = setTimeout(() => {}, 60000);
  live.pendingTimeout = handle;
  games.set('tx', live);
  await transaction('tx', work => {
    expect(work.pendingTimeout).toBe(handle);
  });
  expect(games.get('tx')!.pendingTimeout).toBe(handle);
});

test('transaction не обнаруживает прямую мутацию live entry на месте', async () => {
  const live = entry();
  games.set('tx', live);
  await transaction('tx', work => {
    live.state.deck!.push('external');
    work.state.deck!.push('transaction');
  });
  expect(games.get('tx')!.state.deck).toEqual(['card', 'transaction']);
});
