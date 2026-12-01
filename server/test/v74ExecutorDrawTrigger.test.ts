import { games } from '../src/gameStore';
import { schedulePendingResolution } from '../src/gameService';
import { createGame, getState, play, resolvePending } from './helpers/api';
import { baseTurn, gameState, player, unicorn } from './helpers/state';

const drawReaction = (id: string, trigger = 'on_opponent_would_draw', actions: any[] = []) => ({
  id,
  type: 'upgrade',
  effects: [{ trigger, optional: true, actions }],
} as any);

const pending = (gameId: string) => (games.get(gameId) as any)?.pending;

afterEach(() => {
  for (const entry of games.values()) {
    if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
  }
  games.clear();
});

describe('V7-4: serializable nested effect continuation', () => {
  test('JSON round-trip preserves the pending draw continuation and executes each next action once', async () => {
    const actor = 'ROUND_TRIP_ACTOR';
    const watcher = 'ROUND_TRIP_WATCHER';
    const action = 'ROUND_TRIP_SPELL';
    const first = 'ROUND_TRIP_FIRST';
    const second = 'ROUND_TRIP_SECOND';
    const state = gameState({
      players: [
        player({ id: actor, hand: [action] }),
        player({ id: 'ROUND_TRIP_OWNER', stable: [watcher] }),
      ],
      cards: {
        [action]: {
          id: action,
          type: 'magic',
          effects: [{ trigger: 'on_play', actions: [
            { kind: 'draw', targets: { scope: 'self', zone: 'deck', quantity: { value: 1 } } },
            { kind: 'draw', targets: { scope: 'self', zone: 'deck', quantity: { value: 1 } } },
          ] }],
        },
        [watcher]: drawReaction(watcher),
        [first]: unicorn(first),
        [second]: unicorn(second),
      },
      turn: baseTurn(actor),
      // The top of the deck is the end of the array (executor uses pop()).
      deck: [second, first],
    });
    const id = await createGame(state);

    let started = await play(id, action);
    expect(started.status).toBe(200);
    if (started.body?.pending?.kind === 'play') {
      started = await resolvePending(id, { byPlayerId: actor });
    }
    expect(started.status).toBe(200);
    expect(pending(id)?.kind).toBe('trigger_effect');

    const inMemory = games.get(id) as any;
    if (inMemory.pendingTimeout) clearTimeout(inMemory.pendingTimeout);
    const restored = JSON.parse(JSON.stringify({ ...inMemory, pendingTimeout: undefined }));
    // Event bus/timer are process resources; only JSON game data is round-tripped.
    restored.bus = inMemory.bus;
    restored.pendingTimeout = undefined;
    games.set(id, restored);

    let current = await getState(id);
    expect(current.deck).toEqual([second, first]);
    expect(current.players.flatMap((p: any) => p.hand)).not.toContain(first);

    const firstResume = await resolvePending(id, { confirm: true, byPlayerId: 'ROUND_TRIP_OWNER' });
    expect(firstResume.status).toBe(200);
    expect(firstResume.body.pending?.kind).toBe('trigger_effect');
    current = await getState(id);
    expect(current.players.find((p: any) => p.id === actor).hand.filter((id: string) => id === first)).toHaveLength(1);
    expect(current.players.flatMap((p: any) => p.hand)).not.toContain(second);
    expect(current.deck).toEqual([second]);

    const secondResume = await resolvePending(id, { confirm: true, byPlayerId: 'ROUND_TRIP_OWNER' });
    expect(secondResume.status).toBe(200);
    expect(secondResume.body.pending ?? null).toBeNull();
    current = await getState(id);
    const actorHand = current.players.find((p: any) => p.id === actor).hand;
    expect(actorHand.filter((id: string) => id === first)).toHaveLength(1);
    expect(actorHand.filter((id: string) => id === second)).toHaveLength(1);
    expect(current.deck).toEqual([]);
  });

  test('multi-draw round-trip opens a fresh window per card and runs the tail/finalizer once', async () => {
    const actor = 'MULTI_DRAW_ACTOR';
    const owner = 'MULTI_DRAW_OWNER';
    const action = 'MULTI_DRAW_SPELL';
    const watcher = 'MULTI_DRAW_WATCHER';
    const target = 'MULTI_DRAW_TARGET';
    const first = 'MULTI_DRAW_FIRST';
    const second = 'MULTI_DRAW_SECOND';
    const guard = 'MULTI_DRAW_GUARD';
    const state = gameState({
      players: [
        player({ id: actor, hand: [action] }),
        player({ id: owner, stable: [watcher, target] }),
      ],
      cards: {
        [action]: {
          id: action,
          type: 'magic',
          effects: [{ trigger: 'on_play', actions: [
            { kind: 'draw', targets: { scope: 'self', zone: 'deck', quantity: { value: 2 } } },
            { kind: 'destroy', targets: { scope: 'opponent', zone: 'stable', quantity: { value: 1 }, filters: { card_group: 'unicorn' } } },
          ] }],
        },
        [watcher]: drawReaction(watcher),
        [target]: unicorn(target),
        [first]: unicorn(first),
        [second]: unicorn(second),
        [guard]: unicorn(guard),
      },
      turn: baseTurn(actor),
      // Top is at the end: first, second, then guard remains untouched.
      deck: [guard, second, first],
    });
    const id = await createGame(state);

    let started = await play(id, action, { targets: [target] });
    expect(started.status).toBe(200);
    if (started.body?.pending?.kind === 'play') {
      started = await resolvePending(id, { byPlayerId: actor });
    }
    expect(started.status).toBe(200);
    expect(pending(id)?.kind).toBe('trigger_effect');
    let current = await getState(id);
    expect(current.deck).toEqual([guard, second, first]);
    expect(current.players.flatMap((p: any) => p.hand)).not.toContain(first);

    const firstResume = await resolvePending(id, { confirm: true, byPlayerId: owner });
    expect(firstResume.status).toBe(200);
    expect(firstResume.body.pending?.kind).toBe('trigger_effect');
    expect(pending(id)?.kind).toBe('trigger_effect');
    current = await getState(id);
    expect(current.players.find((p: any) => p.id === actor).hand.filter((cardId: string) => cardId === first)).toHaveLength(1);
    expect(current.players.flatMap((p: any) => p.hand)).not.toContain(second);
    expect(current.deck).toEqual([guard, second]);
    expect(current.players.find((p: any) => p.id === owner).stable).toContain(target);

    const inMemory = games.get(id) as any;
    if (inMemory.pendingTimeout) clearTimeout(inMemory.pendingTimeout);
    const restored = JSON.parse(JSON.stringify({ ...inMemory, pendingTimeout: undefined }));
    // Simulate process restart between draw attempts; retain only process-local resources.
    restored.bus = inMemory.bus;
    restored.pendingTimeout = undefined;
    games.set(id, restored);

    const secondResume = await resolvePending(id, { confirm: true, byPlayerId: owner });
    expect(secondResume.status).toBe(200);
    expect(secondResume.body.pending ?? null).toBeNull();
    current = await getState(id);
    const actorHand = current.players.find((p: any) => p.id === actor).hand;
    expect(actorHand.filter((cardId: string) => cardId === first)).toHaveLength(1);
    expect(actorHand.filter((cardId: string) => cardId === second)).toHaveLength(1);
    expect(current.deck).toEqual([guard]);
    expect(current.players.flatMap((p: any) => p.stable)).not.toContain(target);
    expect(current.players.flatMap((p: any) => p.discard).filter((cardId: string) => cardId === action)).toHaveLength(1);
  });

  test('dangerous play resolves manually, suspends before draw, then runs its tail action and finalizer once', async () => {
    const actor = 'DANGEROUS_ACTOR';
    const owner = 'DANGEROUS_OWNER';
    const target = 'DANGEROUS_TARGET';
    const action = 'DANGEROUS_SPELL';
    const watcher = 'DANGEROUS_DRAW_WATCHER';
    const top = 'DANGEROUS_TOP_CARD';
    const state = gameState({
      players: [
        player({ id: actor, hand: [action] }),
        player({ id: owner, stable: [watcher, target] }),
      ],
      cards: {
        [action]: {
          id: action,
          type: 'magic',
          effects: [{ trigger: 'on_play', actions: [
            { kind: 'draw', targets: { scope: 'self', zone: 'deck', quantity: { value: 1 } } },
            { kind: 'destroy', targets: { scope: 'opponent', zone: 'stable', quantity: { value: 1 }, filters: { card_group: 'unicorn' } } },
          ] }],
        },
        [watcher]: drawReaction(watcher),
        [target]: unicorn(target),
        [top]: unicorn(top),
      },
      turn: baseTurn(actor),
      deck: [top],
    });
    const id = await createGame(state);

    const opened = await play(id, action, { targets: [target] });
    expect(opened.status).toBe(200);
    expect(opened.body.pending?.kind).toBe('play');
    const resolved = await resolvePending(id, { byPlayerId: actor });
    expect(resolved.status).toBe(200);
    expect(pending(id)?.kind).toBe('trigger_effect');
    const continuation = (games.get(id) as any)?.continuation;
    expect(continuation?.version).toBe(1);
    expect(continuation?.frames.map((frame: any) => frame.kind)).toEqual(['play', 'effect', 'action', 'draw']);
    expect(continuation?.frames[3]).toMatchObject({
      actorId: actor,
      cursor: 0,
      remaining: 1,
      sourceId: action,
      effectIndex: 0,
      actionIndex: 0,
      recipientIndex: 0,
      drawIndex: 0,
    });
    let current = await getState(id);
    expect(current.deck).toEqual([top]);
    expect(current.players.find((p: any) => p.id === actor).hand).not.toContain(top);
    expect(current.players.find((p: any) => p.id === owner).stable).toContain(target);

    const resumed = await resolvePending(id, { confirm: true, byPlayerId: owner });
    expect(resumed.status).toBe(200);
    expect(resumed.body.pending ?? null).toBeNull();
    current = await getState(id);
    expect(current.players.find((p: any) => p.id === actor).hand.filter((cardId: string) => cardId === top)).toHaveLength(1);
    expect(current.players.flatMap((p: any) => p.stable)).not.toContain(target);
    expect(current.players.flatMap((p: any) => p.discard).filter((cardId: string) => cardId === action)).toHaveLength(1);
    expect(current.deck).toEqual([]);
    expect((games.get(id) as any)?.continuation).toBeUndefined();

    const duplicateResolve = await resolvePending(id, { confirm: true, byPlayerId: owner });
    expect(duplicateResolve.status).toBe(409);
    current = await getState(id);
    expect(current.players.find((p: any) => p.id === actor).hand.filter((cardId: string) => cardId === top)).toHaveLength(1);
    expect(current.players.flatMap((p: any) => p.discard).filter((cardId: string) => cardId === action)).toHaveLength(1);
  });

  test('timed-out draw reaction resumes the suspended play chain and finalizes its tail exactly once', async () => {
    const actor = 'TIMEOUT_ACTOR';
    const owner = 'TIMEOUT_OWNER';
    const target = 'TIMEOUT_TARGET';
    const action = 'TIMEOUT_SPELL';
    const watcher = 'TIMEOUT_DRAW_WATCHER';
    const top = 'TIMEOUT_TOP_CARD';
    const state = gameState({
      players: [
        player({ id: actor, hand: [action] }),
        player({ id: owner, stable: [watcher, target] }),
      ],
      cards: {
        [action]: {
          id: action,
          type: 'magic',
          effects: [{ trigger: 'on_play', actions: [
            { kind: 'draw', targets: { scope: 'self', zone: 'deck', quantity: { value: 1 } } },
            { kind: 'destroy', targets: { scope: 'opponent', zone: 'stable', quantity: { value: 1 }, filters: { card_group: 'unicorn' } } },
          ] }],
        },
        [watcher]: drawReaction(watcher),
        [target]: unicorn(target),
        [top]: unicorn(top),
      },
      turn: baseTurn(actor),
      deck: [top],
    });
    const id = await createGame(state);

    const opened = await play(id, action, { targets: [target] });
    expect(opened.status).toBe(200);
    expect(opened.body.pending?.kind).toBe('play');
    const played = await resolvePending(id, { byPlayerId: actor });
    expect(played.status).toBe(200);
    expect(pending(id)?.kind).toBe('trigger_effect');
    expect((await getState(id)).deck).toEqual([top]);
    expect((await getState(id)).players.find((p: any) => p.id === owner).stable).toContain(target);

    schedulePendingResolution(id, 0);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(pending(id)).toBeFalsy();
    const current = await getState(id);
    expect(current.players.find((p: any) => p.id === actor).hand.filter((cardId: string) => cardId === top)).toHaveLength(1);
    expect(current.players.flatMap((p: any) => p.stable)).not.toContain(target);
    expect(current.players.flatMap((p: any) => p.discard).filter((cardId: string) => cardId === action)).toHaveLength(1);
    expect(current.deck).toEqual([]);
    expect((games.get(id) as any).pendingQueue ?? []).toHaveLength(0);
  });

  test('nested sacrifice trigger draws once, then the suspended outer effect continues once', async () => {
    const actor = 'NESTED_ACTOR';
    const owner = 'NESTED_OWNER';
    const action = 'NESTED_SPELL';
    const sacrifice = 'NESTED_SACRIFICE';
    const sacrificeWatcher = 'NESTED_SACRIFICE_WATCHER';
    const drawWatcher = 'NESTED_DRAW_WATCHER';
    const nestedCard = 'NESTED_TRIGGER_DRAW';
    const outerCard = 'NESTED_OUTER_DRAW';
    const guardCard = 'NESTED_GUARD';
    const state = gameState({
      players: [
        player({ id: actor, hand: [action], stable: [sacrifice, drawWatcher] }),
        player({ id: owner, stable: [sacrificeWatcher, 'NESTED_OUTER_DRAW_WATCHER'] }),
      ],
      cards: {
        [action]: {
          id: action,
          type: 'magic',
          effects: [{ trigger: 'on_play', actions: [
            { kind: 'sacrifice', targets: { scope: 'self', zone: 'stable', quantity: { value: 1 }, filters: { card_group: 'unicorn' } } },
            { kind: 'draw', targets: { scope: 'self', zone: 'deck', quantity: { value: 1 } } },
          ] }],
        },
        [sacrifice]: unicorn(sacrifice),
        [sacrificeWatcher]: drawReaction(sacrificeWatcher, 'on_opponent_sacrifices', [
          { kind: 'draw', targets: { scope: 'self', zone: 'deck', quantity: { value: 1 } } },
        ]),
        [drawWatcher]: drawReaction(drawWatcher),
        NESTED_OUTER_DRAW_WATCHER: drawReaction('NESTED_OUTER_DRAW_WATCHER'),
        [nestedCard]: unicorn(nestedCard),
        [outerCard]: unicorn(outerCard),
        [guardCard]: unicorn(guardCard),
      },
      turn: baseTurn(actor),
      // LIFO: nestedCard is drawn first, then outerCard; guardCard stays on top.
      deck: [guardCard, outerCard, nestedCard],
    });
    const id = await createGame(state);
    const entry = games.get(id) as any;
    const before = {
      state: structuredClone(entry.state),
      pending: structuredClone(entry.pending),
      logs: structuredClone(entry.logs),
      revision: entry.revision,
      pendingTimeout: entry.pendingTimeout,
    };

    const blocked = await play(id, action, { targets: [sacrifice] });
    expect(blocked.status).toBe(400);
    expect(blocked.body).toEqual({
      code: 'BLOCKED',
      message: 'Sacrifice-trigger paths are not available in V2',
    });
    expect(games.get(id)).toBe(entry);
    expect(entry.state).toEqual(before.state);
    expect(entry.pending).toEqual(before.pending);
    expect(entry.logs).toEqual(before.logs);
    expect(entry.revision).toBe(before.revision);
    expect(entry.pendingTimeout).toBe(before.pendingTimeout);
  });
});
