import express from 'express';
import request from 'supertest';
import gameRouter from '../src/routes/game';
import { EventBus } from '../src/engine/events';
import { GameEntry, games } from '../src/gameStore';
import { gameState, player } from './helpers/state';

type Broadcast = { event: string; payload: any; committed: boolean; revision: number | undefined };

const app = express();
app.use(express.json());
app.use('/api/game', gameRouter);

function makeEntry(): GameEntry {
  return {
    state: gameState({
      players: [
        player({ id: 'active', hand: ['existing'] }),
        player({ id: 'other', hand: ['other-card'] }),
      ],
      cards: {
        existing: { id: 'existing', name: 'Existing', type: 'basic_unicorn', effects: [] },
        'other-card': { id: 'other-card', name: 'Other', type: 'basic_unicorn', effects: [] },
        drawn: { id: 'drawn', name: 'Drawn', type: 'basic_unicorn', effects: [] },
      },
      turn: { currentPlayerId: 'active', phase: 'begin_turn', has_drawn: false },
      deck: ['drawn'],
      discard: [],
    }),
    bus: new EventBus(),
    logs: [{ t: 1, type: 'debug', details: { marker: 'before' } }],
    pending: null,
    revision: 12,
  };
}

function installIo(gameId: string, live: GameEntry): Broadcast[] {
  const broadcasts: Broadcast[] = [];
  app.set('io', {
    to: (room: string) => ({
      emit: (event: string, payload: any) => broadcasts.push({
        event,
        payload: structuredClone(payload),
        committed: room === `game:${gameId}` && games.get(gameId) !== live,
        revision: games.get(gameId)?.revision,
      }),
    }),
  });
  return broadcasts;
}

describe('POST /api/game/:id/draw transaction', () => {
  beforeEach(() => games.clear());
  afterEach(() => {
    for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
    games.clear();
    jest.restoreAllMocks();
  });

  it('rolls back the draw and suppresses publications when a failure occurs after the working-copy mutation', async () => {
    const gameId = 'draw-rollback';
    const live = makeEntry();
    live.pendingTimeout = setTimeout(() => undefined, 60_000);
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);
    const before = {
      state: structuredClone(live.state),
      logs: structuredClone(live.logs),
      pending: structuredClone(live.pending),
      revision: live.revision,
      timer: live.pendingTimeout,
    };
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(Date, 'now').mockImplementation(() => { throw new Error('injected failure after draw mutation'); });

    const response = await request(app).post(`/api/game/${gameId}/draw`).send({ playerId: 'active' });

    expect(response.status).toBe(500);
    expect(games.get(gameId)).toBe(live);
    expect(live.state).toEqual(before.state);
    expect(live.logs).toEqual(before.logs);
    expect(live.pending).toEqual(before.pending);
    expect(live.revision).toBe(before.revision);
    expect(live.pendingTimeout).toBe(before.timer);
    expect(broadcasts).toEqual([]);
  });

  it('returns the raw committed GameState and publishes committed state/logs after the revision advances', async () => {
    const gameId = 'draw-commit';
    const live = makeEntry();
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);

    const response = await request(app).post(`/api/game/${gameId}/draw`).send({ playerId: 'active' });

    const committed = games.get(gameId)!;
    expect(response.status).toBe(200);
    expect(committed).not.toBe(live);
    expect(committed.revision).toBe(13);
    expect(committed.state.players[0].hand).toEqual(['existing', 'drawn']);
    expect(committed.state.deck).toEqual([]);
    expect(committed.state.turn).toMatchObject({ phase: 'action', has_drawn: true });
    expect(committed.logs).toHaveLength(2);
    expect(committed.logs[1]).toMatchObject({ type: 'draw', playerId: 'active', details: { mode: 'official', qty: 1, via: 'rest' } });
    expect(response.body).toEqual(committed.state);
    expect(response.body).not.toHaveProperty('state');
    expect(response.body).not.toHaveProperty('pending');
    expect(broadcasts.map(({ event, committed: wasCommitted, revision }) => ({ event, committed: wasCommitted, revision }))).toEqual([
      { event: 'state_update', committed: true, revision: 13 },
      { event: 'logs_update', committed: true, revision: 13 },
    ]);
    expect(broadcasts[0].payload).toEqual(committed.state);
    expect(broadcasts[1].payload).toEqual(committed.logs);
    expect(live.state.players[0].hand).toEqual(['existing']);
    expect(live.state.deck).toEqual(['drawn']);
    expect(live.revision).toBe(12);
  });
});
