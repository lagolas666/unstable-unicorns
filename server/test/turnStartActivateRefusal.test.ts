import express from 'express';
import request from 'supertest';
import gameRouter from '../src/routes/game';
import { EventBus } from '../src/engine/events';
import { GameEntry, games } from '../src/gameStore';
import { gameState, player } from './helpers/state';

const app = express();
app.use(express.json());
app.use('/api/game', gameRouter);

describe('POST /api/game/:id/turnStart/activate refusal', () => {
  beforeEach(() => games.clear());
  afterEach(() => {
    for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
    games.clear();
  });

  it('preserves the live prompt and has no side effects when its effect is not on_turn_start', async () => {
    const gameId = 'turn-start-activate-wrong-trigger';
    const pending: any = {
      kind: 'prompt',
      actorId: 'active',
      prompts: [{ sourceCardId: 'source-card', effectIdx: 0 }],
    };
    const live: GameEntry = {
      state: gameState({
        players: [player({ id: 'active', stable: ['source-card'] }), player({ id: 'other' })],
        cards: {
          'source-card': {
            id: 'source-card',
            effects: [{ trigger: 'on_play', actions: [] }],
          },
        },
        turn: { currentPlayerId: 'active', phase: 'begin_turn', has_drawn: false },
      }),
      bus: new EventBus(),
      logs: [{ t: 1, type: 'debug', details: { marker: 'before' } }],
      pending,
      pendingTimeout: setTimeout(() => undefined, 60_000),
      revision: 12,
    };
    games.set(gameId, live);

    const broadcasts: Array<{ event: string; payload: any }> = [];
    app.set('io', {
      to: () => ({ emit: (event: string, payload: any) => broadcasts.push({ event, payload }) }),
    });
    const before = {
      state: structuredClone(live.state),
      pending: structuredClone(live.pending),
      logs: structuredClone(live.logs),
      revision: live.revision,
      timer: live.pendingTimeout,
    };

    const response = await request(app)
      .post(`/api/game/${gameId}/turnStart/activate`)
      .send({ sourceCardId: 'source-card', effectIdx: 0 });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: 'effect_not_on_turn_start' });
    expect(games.get(gameId)).toBe(live);
    expect(live.state).toEqual(before.state);
    expect(live.pending).toBe(pending);
    expect(live.pending).toEqual(before.pending);
    expect(live.logs).toEqual(before.logs);
    expect(live.revision).toBe(before.revision);
    expect(live.pendingTimeout).toBe(before.timer);
    expect(broadcasts).toEqual([]);
  });
});
