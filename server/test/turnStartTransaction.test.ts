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

function makeEntry(phase = 'begin_turn', currentPlayerId = 'active'): GameEntry {
  return {
    state: gameState({
      players: [
        player({ id: 'active', hand: ['drawn-by-effect'], stable: ['trigger-card'] }),
        player({ id: 'other', hand: ['other-card'] }),
      ],
      cards: {
        'trigger-card': {
          id: 'trigger-card',
          effects: [
            { trigger: 'on_turn_start', actions: [{ kind: 'discard', targets: { zone: 'hand', quantity: { value: 1 } } }] },
            { trigger: 'on_turn_start', optional: true, actions: [] },
          ],
        },
      },
      turn: { currentPlayerId, phase, has_drawn: false },
      deck: [],
      discard: [],
    }),
    bus: new EventBus(),
    logs: [{ t: 1, type: 'debug', details: { marker: 'before' } }],
    pending: null,
    revision: 7,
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

describe('POST /api/game/:id/turnStart transaction', () => {
  beforeEach(() => games.clear());
  afterEach(() => {
    for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
    games.clear();
    jest.restoreAllMocks();
  });

  it('commits the real turn-start effect and prompt before publishing revisioned state', async () => {
    const gameId = 'turn-start-commit';
    const live = makeEntry();
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);

    const response = await request(app).post(`/api/game/${gameId}/turnStart`).send({});

    expect(response.status).toBe(200);
    const committed = games.get(gameId)!;
    expect(committed).not.toBe(live);
    expect(committed.state.players[0].hand).toEqual([]);
    expect(committed.state.players[0].discard).toEqual(['drawn-by-effect']);
    expect(committed.pending).toMatchObject({
      kind: 'prompt',
      actorId: 'active',
      prompts: [{ sourceCardId: 'trigger-card', effectIdx: 1 }],
      revision: 8,
    });
    expect(committed.logs).toHaveLength(2);
    expect(committed.logs[1]).toMatchObject({ type: 'play', playerId: 'active', details: { turnStartResolved: false } });
    expect(committed.revision).toBe(8);
    expect(response.body).toEqual({ state: committed.state, pending: committed.pending });
    expect(broadcasts.map(({ event, committed: wasCommitted, revision }) => ({ event, committed: wasCommitted, revision }))).toEqual([
      { event: 'pending_update', committed: true, revision: 8 },
      { event: 'state_update', committed: true, revision: 8 },
      { event: 'logs_update', committed: true, revision: 8 },
    ]);
    expect(broadcasts.map(({ payload }) => payload)).toEqual([committed.pending, committed.state, committed.logs]);
    expect(live.state.players[0].hand).toEqual(['drawn-by-effect']);
  });

  it('rolls back after a real turn-start mutation fails without changing live state, pending, logs, revision, timer, or broadcasts', async () => {
    const gameId = 'turn-start-rollback';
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
    jest.spyOn(Date, 'now').mockImplementation(() => { throw new Error('injected failure after turn-start mutation'); });

    const response = await request(app).post(`/api/game/${gameId}/turnStart`).send({});

    expect(response.status).toBe(500);
    expect(games.get(gameId)).toBe(live);
    expect(live.state).toEqual(before.state);
    expect(live.pending).toEqual(before.pending);
    expect(live.logs).toEqual(before.logs);
    expect(live.revision).toBe(before.revision);
    expect(live.pendingTimeout).toBe(before.timer);
    expect(broadcasts).toEqual([]);
  });

  it('refuses a non-begin-turn phase before side effects and preserves the phase error code', async () => {
    const gameId = 'turn-start-phase-refusal';
    const live = makeEntry('action');
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);

    const response = await request(app).post(`/api/game/${gameId}/turnStart`).send({});

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: 'not_in_begin_turn' });
    expect(games.get(gameId)).toBe(live);
    expect(live.state.players[0].hand).toEqual(['drawn-by-effect']);
    expect(live.pending).toBeNull();
    expect(live.logs).toHaveLength(1);
    expect(live.revision).toBe(7);
    expect(broadcasts).toEqual([]);
  });

  it('refuses when the current actor is not owned by the game before side effects', async () => {
    const gameId = 'turn-start-actor-refusal';
    const live = makeEntry('begin_turn', 'missing-actor');
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);

    const response = await request(app).post(`/api/game/${gameId}/turnStart`).send({});

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: 'bad_request', message: 'Current player not found' });
    expect(games.get(gameId)).toBe(live);
    expect(live.state.players[0].hand).toEqual(['drawn-by-effect']);
    expect(live.pending).toBeNull();
    expect(live.logs).toHaveLength(1);
    expect(live.revision).toBe(7);
    expect(broadcasts).toEqual([]);
  });
});




