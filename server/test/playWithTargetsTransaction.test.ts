import express from 'express';
import request from 'supertest';
import gameRouter from '../src/routes/game';
import { EventBus } from '../src/engine/events';
import { GameEntry, games } from '../src/gameStore';
import { gameState, player } from './helpers/state';

type Broadcast = { event: string; payload: any };

const app = express();
app.use(express.json());
app.use('/api/game', gameRouter);

const blockedResponse = {
  code: 'BLOCKED',
  message: 'playWithTargets is temporarily unavailable',
};

function makeEntry(): GameEntry {
  return {
    state: gameState({
      players: [
        player({ id: 'active', hand: ['target-card', 'downgrade-card'] }),
        player({ id: 'other', stable: ['victim'] }),
      ],
      cards: {
        'target-card': {
          id: 'target-card', type: 'magic',
          effects: [{ trigger: 'on_play', actions: [{ kind: 'destroy', targets: { scope: 'opponent', zone: 'stable' } }] }],
        },
        'downgrade-card': { id: 'downgrade-card', type: 'downgrade', effects: [] },
        victim: { id: 'victim', type: 'basic_unicorn', effects: [] },
      },
      turn: { currentPlayerId: 'active', phase: 'action', has_drawn: true },
      deck: [],
      discard: [],
    }),
    bus: new EventBus(),
    logs: [{ t: 1, type: 'debug', details: { marker: 'before' } }],
    pending: { kind: 'play', actorId: 'other', cardId: 'sentinel', revision: 6, status: 'open' } as any,
    revision: 7,
  };
}

function installIo(gameId: string): Broadcast[] {
  const broadcasts: Broadcast[] = [];
  app.set('io', {
    to: () => ({
      emit: (event: string, payload: any) => broadcasts.push({
        event,
        payload: structuredClone(payload),
      }),
    }),
  });
  return broadcasts;
}

describe('POST /api/game/:id/playWithTargets blocked admission', () => {
  beforeEach(() => games.clear());
  afterEach(() => {
    for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
    games.clear();
    jest.restoreAllMocks();
  });

  it('returns 400/BLOCKED for an existing game without mutating or publishing', async () => {
    const gameId = 'play-with-targets-blocked-existing';
    const live = makeEntry();
    live.pendingTimeout = setTimeout(() => undefined, 60_000);
    games.set(gameId, live);
    const broadcasts = installIo(gameId);
    const before = {
      state: structuredClone(live.state),
      pending: structuredClone(live.pending),
      logs: structuredClone(live.logs),
      revision: live.revision,
      timer: live.pendingTimeout,
    };

    const response = await request(app).post(`/api/game/${gameId}/playWithTargets`)
      .send({ cardId: 'target-card', targets: ['victim'] });

    expect(response.status).toBe(400);
    expect(response.body).toEqual(blockedResponse);
    expect(games.get(gameId)).toBe(live);
    expect(live.state).toEqual(before.state);
    expect(live.pending).toEqual(before.pending);
    expect(live.logs).toEqual(before.logs);
    expect(live.revision).toBe(before.revision);
    expect(live.pendingTimeout).toBe(before.timer);
    expect(broadcasts).toEqual([]);
  });

  it('returns the same 400/BLOCKED response for an unknown game id', async () => {
    const gameId = 'play-with-targets-blocked-unknown';
    const broadcasts = installIo(gameId);

    const response = await request(app).post(`/api/game/${gameId}/playWithTargets`)
      .send({ cardId: 'target-card', targets: ['victim'] });

    expect(response.status).toBe(400);
    expect(response.body).toEqual(blockedResponse);
    expect(games.has(gameId)).toBe(false);
    expect(broadcasts).toEqual([]);
  });
});
