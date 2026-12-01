import express from 'express';
import request from 'supertest';
import gameRouter from '../src/routes/game';
import { EventBus } from '../src/engine/events';
import * as executor from '../src/engine/executor';
import * as gameService from '../src/gameService';
import { GameEntry, games } from '../src/gameStore';
import { gameState, player } from './helpers/state';

type Broadcast = { event: string; payload: any; revision: number | undefined; committed: boolean };

const app = express();
app.use(express.json());
app.use('/api/game', gameRouter);

type ActivateInput = { sourceCardId: string; effectIdx: number };

function makeEntry(effect: any, input: ActivateInput): GameEntry {
  const sourceCardId = input.sourceCardId;
  return {
    state: gameState({
      players: [
        player({ id: 'active', hand: ['card-to-discard'], stable: [sourceCardId] }),
        player({ id: 'other', stable: ['opponent-unicorn'] }),
      ],
      cards: {
        [sourceCardId]: { id: sourceCardId, effects: [effect] },
        'card-to-discard': { id: 'card-to-discard', type: 'basic_unicorn', effects: [] },
        'opponent-unicorn': { id: 'opponent-unicorn', type: 'basic_unicorn', effects: [] },
      },
      turn: { currentPlayerId: 'active', phase: 'begin_turn', has_drawn: false },
      deck: ['deck-card'],
      discard: [],
    }),
    bus: new EventBus(),
    logs: [{ t: 1, type: 'debug', details: { marker: 'before' } }],
    pending: { kind: 'prompt', actorId: 'active', prompts: [{ sourceCardId, effectIdx: input.effectIdx }] } as any,
    pendingTimeout: undefined,
    revision: 20,
  };
}

function installIo(gameId: string, live: GameEntry): Broadcast[] {
  const broadcasts: Broadcast[] = [];
  app.set('io', {
    to: (room: string) => ({
      emit: (event: string, payload: any) => broadcasts.push({
        event,
        payload: structuredClone(payload),
        revision: games.get(gameId)?.revision,
        committed: room === `game:${gameId}` && games.get(gameId) !== live,
      }),
    }),
  });
  return broadcasts;
}

function activateHandler(): (req: any, res: any) => Promise<unknown> {
  const layer = (gameRouter as any).stack.find((candidate: any) =>
    candidate.route?.path === '/:id/turnStart/activate' && candidate.route.methods.post,
  );
  if (!layer) throw new Error('REST turnStart/activate route not registered');
  return layer.route.stack[0].handle;
}

async function invokeActivateDirectly(gameId: string, input: ActivateInput) {
  const response: { statusCode?: number; body?: unknown } = {};
  const res = {
    status(code: number) { response.statusCode = code; return this; },
    json(body: unknown) { response.body = body; return this; },
  };
  let thrown: unknown;
  try {
    await activateHandler()({ params: { id: gameId }, body: input, app }, res);
  } catch (error) {
    thrown = error;
  }
  return { response, thrown };
}

describe('POST /api/game/:id/turnStart/activate transaction', () => {
  beforeEach(() => games.clear());
  afterEach(() => {
    for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
    games.clear();
    jest.restoreAllMocks();
  });

  it('commits an ordinary reaction window before publishing its revision and scheduling the timer', async () => {
    const gameId = 'turn-start-activate-reaction-commit';
    const input = { sourceCardId: 'reaction-source', effectIdx: 0 };
    const live = makeEntry({ trigger: 'on_turn_start', actions: [] }, input);
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);
    const timerOrder: Array<{ committed: boolean; revision: number | undefined }> = [];
    const schedule = gameService.schedulePendingResolution;
    jest.spyOn(gameService, 'schedulePendingResolution').mockImplementation(((id: string, ...rest: any[]) => {
      timerOrder.push({ committed: games.get(id) !== live, revision: games.get(id)?.revision });
      return (schedule as any)(id, ...rest);
    }) as any);

    const response = await request(app).post(`/api/game/${gameId}/turnStart/activate`).send(input);

    expect(response.status).toBe(200);
    const committed = games.get(gameId)!;
    expect(committed).not.toBe(live);
    expect(committed.revision).toBe(21);
    expect(committed.pending).toMatchObject({ kind: 'turn_start_effect', actorId: 'active', sourceCardId: input.sourceCardId, effectIdx: 0 });
    expect(committed.pendingTimeout).toBeDefined();
    expect(response.body).toMatchObject({ state: committed.state, pending: committed.pending });
    expect(broadcasts.map(({ event, committed: wasCommitted, revision }) => ({ event, committed: wasCommitted, revision }))).toEqual([
      { event: 'pending_update', committed: true, revision: 21 },
    ]);
    expect(timerOrder).toEqual([{ committed: true, revision: 21 }]);
  });

  it('commits the uncounterable-steal interception window before publishing and scheduling', async () => {
    const gameId = 'turn-start-activate-uncounterable-steal-commit';
    const input = { sourceCardId: 'steal-source', effectIdx: 0 };
    const live = makeEntry({
      trigger: 'on_turn_start',
      uncounterable: true,
      actions: [{ kind: 'steal', from: { scope: 'opponent', zone: 'stable', quantity: { value: 1 } }, to: { scope: 'self', zone: 'stable' } }],
    }, input);
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);

    const response = await request(app).post(`/api/game/${gameId}/turnStart/activate`).send(input);

    expect(response.status).toBe(200);
    const committed = games.get(gameId)!;
    expect(committed).not.toBe(live);
    expect(committed.revision).toBe(21);
    expect(committed.pending).toMatchObject({
      kind: 'turn_start_effect', actorId: 'active', sourceCardId: input.sourceCardId, effectIdx: 0,
      uncounterable: true, allow_intercept: true,
    });
    expect(committed.pendingTimeout).toBeDefined();
    expect(response.body.pending).toMatchObject(committed.pending as any);
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]).toMatchObject({ event: 'pending_update', committed: true, revision: 21 });
  });

  it('commits an immediate uncounterable effect, its log, and state publications in one revision', async () => {
    const gameId = 'turn-start-activate-immediate-commit';
    const input = { sourceCardId: 'immediate-source', effectIdx: 0 };
    const live = makeEntry({
      trigger: 'on_turn_start',
      uncounterable: true,
      actions: [{ kind: 'discard', targets: { scope: 'self', zone: 'hand', quantity: { value: 1 } } }],
    }, input);
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);

    const response = await request(app).post(`/api/game/${gameId}/turnStart/activate`).send(input);

    expect(response.status).toBe(200);
    const committed = games.get(gameId)!;
    expect(committed).not.toBe(live);
    expect(committed.revision).toBe(21);
    expect(committed.state.players[0].hand).toEqual([]);
    expect(committed.state.players[0].discard).toEqual(['card-to-discard']);
    expect(committed.pending).toBeNull();
    expect(committed.logs).toHaveLength(2);
    expect(committed.logs[1]).toMatchObject({ type: 'turn_start_effect', playerId: 'active', details: { sourceCardId: input.sourceCardId, effectIdx: 0, auto: true } });
    expect(response.body).toMatchObject({ state: committed.state, pending: null });
    expect(broadcasts.map(({ event, committed: wasCommitted, revision }) => ({ event, committed: wasCommitted, revision }))).toEqual([
      { event: 'state_update', committed: true, revision: 21 },
      { event: 'pending_update', committed: true, revision: 21 },
      { event: 'logs_update', committed: true, revision: 21 },
    ]);
  });

  it('rolls back an immediate uncounterable effect after a real discard mutation fails', async () => {
    const gameId = 'turn-start-activate-immediate-rollback';
    const input = { sourceCardId: 'immediate-source', effectIdx: 0 };
    const live = makeEntry({
      trigger: 'on_turn_start',
      uncounterable: true,
      actions: [{ kind: 'discard', targets: { scope: 'self', zone: 'hand', quantity: { value: 1 } } }],
    }, input);
    live.pendingTimeout = setTimeout(() => undefined, 60_000);
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);
    const before = {
      state: structuredClone(live.state),
      pending: structuredClone(live.pending),
      logs: structuredClone(live.logs),
      revision: live.revision,
      timer: live.pendingTimeout,
    };
    const originalResolveEffect = executor.resolveEffect;
    let mutationObserved = false;
    jest.spyOn(executor, 'resolveEffect').mockImplementation(async (ctx, actor, cardId, effect) => {
      const result = await originalResolveEffect(ctx, actor, cardId, effect);
      const workingPlayer = ctx.state.players.find((candidate: any) => candidate.id === 'active')!;
      mutationObserved = workingPlayer.hand.length === 0 && workingPlayer.discard.includes('card-to-discard');
      if (mutationObserved) throw new Error('injected failure after immediate turn-start discard mutation');
      return result;
    });

    await invokeActivateDirectly(gameId, input);

    expect(mutationObserved).toBe(true);
    expect(games.get(gameId)).toBe(live);
    expect(live.state).toEqual(before.state);
    expect(live.pending).toEqual(before.pending);
    expect(live.logs).toEqual(before.logs);
    expect(live.revision).toBe(before.revision);
    expect(live.pendingTimeout).toBe(before.timer);
    expect(broadcasts).toEqual([]);
  });
});
