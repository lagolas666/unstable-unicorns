import express from 'express';
import request from 'supertest';
import gameRouter from '../src/routes/game';
import { EventBus } from '../src/engine/events';
import * as executor from '../src/engine/executor';
import { GameEntry, games } from '../src/gameStore';
import { gameState, player } from './helpers/state';

type Broadcast = { event: string; payload: any; revision: number | undefined; committed: boolean };

const app = express();
app.use(express.json());
app.use('/api/game', gameRouter);

function makeEntry(promptCount = 1): GameEntry {
  const prompts = Array.from({ length: promptCount }, (_, effectIdx) => ({ sourceCardId: 'source-card', effectIdx }));
  return {
    state: gameState({
      players: [
        player({ id: 'active', hand: ['card-to-discard'], stable: ['source-card'] }),
        player({ id: 'other', stable: ['opponent-unicorn'] }),
      ],
      cards: {
        'source-card': {
          id: 'source-card',
          type: 'basic_unicorn',
          effects: prompts.map(() => ({
            trigger: 'on_turn_start',
            actions: [{ kind: 'discard', targets: { scope: 'self', zone: 'hand', quantity: { value: 1 } } }],
          })),
        },
        'card-to-discard': { id: 'card-to-discard', type: 'basic_unicorn', effects: [] },
        'opponent-unicorn': { id: 'opponent-unicorn', type: 'basic_unicorn', effects: [] },
      },
      turn: { currentPlayerId: 'active', phase: 'begin_turn', has_drawn: false },
      deck: ['deck-card'],
      discard: [],
    }),
    bus: new EventBus(),
    logs: [{ t: 1, type: 'debug', details: { marker: 'before' } }],
    pending: { kind: 'prompt', actorId: 'active', prompts } as any,
    pendingTimeout: undefined,
    revision: 30,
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

describe('POST /api/game/:id/turnStart/choose transaction', () => {
  beforeEach(() => games.clear());
  afterEach(() => {
    for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
    games.clear();
    jest.restoreAllMocks();
  });

  it('commits use mutation and pending bookkeeping before publishing', async () => {
    const gameId = 'turn-start-choose-commit';
    const live = makeEntry(2);
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);

    const response = await request(app).post(`/api/game/${gameId}/turnStart/choose`).send({ choice: 'use', promptIndex: 0 });

    expect(response.status).toBe(200);
    const committed = games.get(gameId)!;
    expect(committed).not.toBe(live);
    expect(committed.revision).toBe(31);
    expect(committed.state.players[0].hand).toEqual([]);
    expect(committed.state.players[0].discard).toEqual(['card-to-discard']);
    expect(committed.pending).toMatchObject({ kind: 'prompt', prompts: [{ sourceCardId: 'source-card', effectIdx: 1 }] });
    expect(response.body).toMatchObject({ state: committed.state, pending: committed.pending });
    expect(broadcasts.map(({ event, committed: didCommit, revision }) => ({ event, committed: didCommit, revision }))).toEqual([
      { event: 'state_update', committed: true, revision: 31 },
      { event: 'pending_update', committed: true, revision: 31 },
    ]);
  });

  it('rolls back state, pending, logs, revision, timer, and broadcasts after an effect mutates then fails', async () => {
    const gameId = 'turn-start-choose-rollback';
    const live = makeEntry();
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
      if (mutationObserved) throw new Error('injected failure after turn-start choose discard mutation');
      return result;
    });

    const response = await request(app).post(`/api/game/${gameId}/turnStart/choose`).send({ choice: 'use' });

    expect(mutationObserved).toBe(true);
    expect(response.status).toBe(500);
    expect(games.get(gameId)).toBe(live);
    expect(live.state).toEqual(before.state);
    expect(live.pending).toEqual(before.pending);
    expect(live.logs).toEqual(before.logs);
    expect(live.revision).toBe(before.revision);
    expect(live.pendingTimeout).toBe(before.timer);
    expect(broadcasts).toEqual([]);
  });

  it('commits skip of the final prompt and clears pending', async () => {
    const gameId = 'turn-start-choose-skip-last';
    const live = makeEntry();
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);

    const response = await request(app).post(`/api/game/${gameId}/turnStart/choose`).send({ choice: 'skip' });

    expect(response.status).toBe(200);
    const committed = games.get(gameId)!;
    expect(committed).not.toBe(live);
    expect(committed.revision).toBe(31);
    expect(committed.pending).toBeNull();
    expect(committed.state.players[0].hand).toEqual(['card-to-discard']);
    expect(response.body).toMatchObject({ state: committed.state, pending: null });
    expect(broadcasts.map(({ event, committed: didCommit, revision }) => ({ event, committed: didCommit, revision }))).toEqual([
      { event: 'state_update', committed: true, revision: 31 },
      { event: 'pending_update', committed: true, revision: 31 },
    ]);
  });

  it('preserves the 422 discard refusal contract without mutating the live entry', async () => {
    const gameId = 'turn-start-choose-discard-refusal';
    const live = makeEntry();
    live.state.players[0].hand = [];
    const effect = live.state.cards['source-card'].effects[0];
    (effect.actions[0] as any).targets.quantity.value = 2;
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);
    const beforeState = structuredClone(live.state);
    const beforePending = structuredClone(live.pending);
    const beforeLogs = structuredClone(live.logs);

    const response = await request(app).post(`/api/game/${gameId}/turnStart/choose`).send({ choice: 'use' });

    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ code: 'not_enough_cards_to_discard', message: 'Not enough cards to discard (0/2)' });
    expect(games.get(gameId)).toBe(live);
    expect(live.state).toEqual(beforeState);
    expect(live.pending).toEqual(beforePending);
    expect(live.logs).toEqual(beforeLogs);
    expect(live.revision).toBe(30);
    expect(broadcasts).toEqual([]);
  });

  it('preserves the refusal response and live entry for an invalid prompt index', async () => {
    const gameId = 'turn-start-choose-invalid-index';
    const live = makeEntry();
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);
    const beforeState = structuredClone(live.state);
    const beforePending = structuredClone(live.pending);
    const beforeLogs = structuredClone(live.logs);

    const response = await request(app).post(`/api/game/${gameId}/turnStart/choose`).send({ choice: 'skip', promptIndex: 4 });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: 'invalid_prompt_index', message: 'Invalid prompt index' });
    expect(games.get(gameId)).toBe(live);
    expect(live.state).toEqual(beforeState);
    expect(live.pending).toEqual(beforePending);
    expect(live.logs).toEqual(beforeLogs);
    expect(live.revision).toBe(30);
    expect(broadcasts).toEqual([]);
  });
});
