import express from 'express';
import request from 'supertest';
import gameRouter from '../src/routes/game';
import * as executor from '../src/engine/executor';
import { EventBus } from '../src/engine/events';
import { GameEntry, games } from '../src/gameStore';
import { gameState, player } from './helpers/state';

const app = express();
app.use(express.json());
app.use('/api/game', gameRouter);

type Broadcast = { event: string; committed: boolean; revision: number | undefined };

function makeEntry(withEndEffect = false): GameEntry {
  return {
    state: gameState({
      players: [
        player({ id: 'active', hand: ['held-card'], stable: withEndEffect ? ['end-effect-card'] : [] }),
        player({ id: 'other', hand: ['other-card'] }),
      ],
      cards: withEndEffect ? {
        'end-effect-card': {
          id: 'end-effect-card',
          effects: [{ trigger: 'on_turn_end', actions: [{ kind: 'discard', targets: { scope: 'self', zone: 'hand', quantity: { value: 1 } } }] }],
        },
      } : {},
      turn: { currentPlayerId: 'active', phase: 'action', has_drawn: true },
      deck: ['deck-card'],
      discard: [],
    }),
    bus: new EventBus(),
    logs: [{ t: 1, type: 'debug', details: { marker: 'before' } }],
    pending: null,
    revision: 4,
  };
}

function installIo(gameId: string, live: GameEntry): Broadcast[] {
  const broadcasts: Broadcast[] = [];
  app.set('io', {
    to: (room: string) => ({
      emit: (event: string) => broadcasts.push({
        event,
        committed: room === `game:${gameId}` && games.get(gameId) !== live,
        revision: games.get(gameId)?.revision,
      }),
    }),
  });
  return broadcasts;
}

describe('POST /api/game/:id/endTurn transaction', () => {
  beforeEach(() => games.clear());
  afterEach(() => {
    for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
    games.clear();
    jest.restoreAllMocks();
  });

  it('commits the turn pass before publishing revisioned state and logs', async () => {
    const gameId = 'end-turn-commit';
    const live = makeEntry();
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);

    const response = await request(app).post(`/api/game/${gameId}/endTurn`).send({});

    expect(response.status).toBe(200);
    const committed = games.get(gameId)!;
    expect(committed).not.toBe(live);
    expect(committed.revision).toBe(5);
    expect(committed.state.turn.currentPlayerId).toBe('other');
    expect(committed.state.turn.phase).toBe('begin_turn');
    expect(committed.logs.at(-1)).toMatchObject({ type: 'end', playerId: 'active' });
    expect(response.body).toEqual(committed.state);
    expect(broadcasts).toEqual([
      { event: 'state_update', committed: true, revision: 5 },
      { event: 'logs_update', committed: true, revision: 5 },
    ]);
  });

  it('rolls back after a real on_turn_end discard mutation fails', async () => {
    const gameId = 'end-turn-rollback';
    const live = makeEntry(true);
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
      mutationObserved = ctx.state.players[0].hand.length === 0
        && ctx.state.players[0].discard.includes('held-card');
      if (mutationObserved) throw new Error('injected failure after end-turn discard mutation');
      return result;
    });

    const response = await request(app).post(`/api/game/${gameId}/endTurn`).send({});

    expect(response.status).toBe(500);
    expect(mutationObserved).toBe(true);
    expect(games.get(gameId)).toBe(live);
    expect(live.state).toEqual(before.state);
    expect(live.pending).toEqual(before.pending);
    expect(live.logs).toEqual(before.logs);
    expect(live.revision).toBe(before.revision);
    expect(live.pendingTimeout).toBe(before.timer);
    expect(broadcasts).toEqual([]);
  });

  it('commits the hand-limit pending response and installs its timer after commit', async () => {
    const gameId = 'end-turn-hand-limit';
    const live = makeEntry();
    live.state.players[0].hand = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);
    const timerSchedule: Array<{ committed: boolean; revision: number | undefined }> = [];
    const originalSetTimeout = global.setTimeout;
    jest.spyOn(global, 'setTimeout').mockImplementation(((callback: (...args: any[]) => void, ...args: any[]) => {
      timerSchedule.push({ committed: games.get(gameId) !== live, revision: games.get(gameId)?.revision });
      return originalSetTimeout(callback, ...args);
    }) as any);

    const response = await request(app).post(`/api/game/${gameId}/endTurn`).send({});

    expect(response.status).toBe(200);
    const committed = games.get(gameId)!;
    expect(committed).not.toBe(live);
    expect(committed.revision).toBe(5);
    expect(committed.pending).toMatchObject({ kind: 'await_choice', purpose: 'hand_limit', actorId: 'active' });
    expect(committed.pendingTimeout).toBeDefined();
    expect(response.body).toEqual({ pending: committed.pending, state: committed.state });
    expect(broadcasts).toEqual([
      { event: 'pending_update', committed: true, revision: 5 },
      { event: 'logs_update', committed: true, revision: 5 },
    ]);
    expect(timerSchedule).toEqual([{ committed: true, revision: 5 }]);
  });

  it('refuses a finished game without mutating or publishing', async () => {
    const gameId = 'end-turn-refusal';
    const live = makeEntry();
    (live.state as any).winnerId = 'active';
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);
    const before = structuredClone(live.state);

    const response = await request(app).post(`/api/game/${gameId}/endTurn`).send({});

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ message: 'Game is over', gameOver: true, winnerId: 'active' });
    expect(games.get(gameId)).toBe(live);
    expect(live.state).toEqual(before);
    expect(live.logs).toHaveLength(1);
    expect(live.revision).toBe(4);
    expect(broadcasts).toEqual([]);
  });
});
