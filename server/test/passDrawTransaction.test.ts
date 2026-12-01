import express from 'express';
import request from 'supertest';
import gameRouter from '../src/routes/game';
import * as gameService from '../src/gameService';
import { EventBus } from '../src/engine/events';
import { GameEntry, games } from '../src/gameStore';
import { gameState, player } from './helpers/state';

const app = express();
app.use(express.json());
app.use('/api/game', gameRouter);

function makeEntry(): GameEntry {
  return {
    state: gameState({
      players: [player({ id: 'active', hand: ['existing'], action_points: 2 })],
      cards: {},
      turn: { currentPlayerId: 'active', phase: 'action', has_drawn: false },
      deck: ['top-card'],
      discard: [],
    }),
    bus: new EventBus(),
    logs: [],
    pending: null,
  };
}

describe('POST /api/game/:id/passDraw transaction', () => {
  beforeEach(() => games.clear());
  afterEach(() => games.clear());

  it('commits one draw and one action point before broadcasting the unchanged raw-state response', async () => {
    const live = makeEntry();
    games.set('pass-draw-commit', live);
    const emitted: Array<{ event: string; committed: boolean }> = [];
    const io = {
      to: () => ({
        emit: (event: string) => emitted.push({ event, committed: games.get('pass-draw-commit') !== live }),
      }),
    };
    app.set('io', io);

    const response = await request(app).post('/api/game/pass-draw-commit/passDraw');

    expect(response.status).toBe(200);
    expect(response.body).toHaveProperty('players');
    expect(response.body.players[0].hand).toEqual(['existing', 'top-card']);
    expect(response.body.players[0].action_points).toBe(1);
    expect(response.body.deck).toEqual([]);
    expect(games.get('pass-draw-commit')?.logs).toHaveLength(1);
    expect(games.get('pass-draw-commit')?.revision).toBe(1);
    expect(emitted).toEqual([
      { event: 'state_update', committed: true },
      { event: 'logs_update', committed: true },
    ]);
  });

  it('rolls back state and suppresses broadcasts when the transition fails before commit', async () => {
    const live = makeEntry();
    games.set('pass-draw-rollback', live);
    const emit = jest.fn();
    app.set('io', { to: () => ({ emit }) });
    const failure = jest.spyOn(gameService, 'maybeEndOnDeckEmpty').mockImplementation(() => {
      throw new Error('injected transition failure');
    });

    try {
      const response = await request(app).post('/api/game/pass-draw-rollback/passDraw');

      expect(response.status).toBe(500);
      expect(games.get('pass-draw-rollback')).toBe(live);
      expect(live.state.players[0].hand).toEqual(['existing']);
      expect(live.state.players[0].action_points).toBe(2);
      expect(live.state.deck).toEqual(['top-card']);
      expect(live.logs).toEqual([]);
      expect(emit).not.toHaveBeenCalled();
    } finally {
      failure.mockRestore();
    }
  });

  it('refuses an invalid action phase without changing the live game or publishing', async () => {
    const live = makeEntry();
    live.state.turn.phase = 'draw';
    games.set('pass-draw-refusal', live);
    const emit = jest.fn();
    app.set('io', { to: () => ({ emit }) });

    const response = await request(app).post('/api/game/pass-draw-refusal/passDraw');

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: 'not_in_action_phase' });
    expect(games.get('pass-draw-refusal')).toBe(live);
    expect(live.state.players[0].hand).toEqual(['existing']);
    expect(live.state.players[0].action_points).toBe(2);
    expect(live.state.deck).toEqual(['top-card']);
    expect(live.logs).toEqual([]);
    expect(emit).not.toHaveBeenCalled();
  });
});
