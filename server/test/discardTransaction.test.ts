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

function makeEntry(phase: string = 'action'): GameEntry {
  return {
    state: gameState({
      players: [
        player({ id: 'active', hand: ['discard-me'], discard: ['old-discard'] }),
        player({ id: 'other', hand: ['other-card'] }),
      ],
      cards: {},
      turn: { currentPlayerId: 'active', phase, has_drawn: true },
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

describe('POST /api/game/:id/discard transaction', () => {
  beforeEach(() => games.clear());
  afterEach(() => {
    games.clear();
    jest.restoreAllMocks();
  });

  it('discards from the current player and publishes the committed state and logs', async () => {
    const gameId = 'discard-commit';
    const live = makeEntry('end_turn');
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);

    const response = await request(app).post(`/api/game/${gameId}/discard`).send({ cardId: 'discard-me' });

    expect(response.status).toBe(200);
    const committed = games.get(gameId)!;
    expect(committed).not.toBe(live);
    expect(committed.state.players[0].hand).toEqual([]);
    expect(committed.state.players[0].discard).toEqual(['old-discard', 'discard-me']);
    expect(committed.state.players[1].hand).toEqual(['other-card']);
    expect(committed.logs).toHaveLength(2);
    expect(committed.logs[1]).toMatchObject({ type: 'discard', playerId: 'active', details: { cardId: 'discard-me' } });
    expect(committed.revision).toBe(8);
    expect(response.body).toEqual(committed.state);
    expect(broadcasts.map(({ event, committed: wasCommitted, revision }) => ({ event, committed: wasCommitted, revision }))).toEqual([
      { event: 'state_update', committed: true, revision: 8 },
      { event: 'logs_update', committed: true, revision: 8 },
    ]);
    expect(broadcasts[0].payload).toEqual(committed.state);
    expect(broadcasts[1].payload).toEqual(committed.logs);
    expect(live.state.players[0].hand).toEqual(['discard-me']);
    expect(live.state.players[0].discard).toEqual(['old-discard']);
  });

  it('rolls back the hand/discard mutation and suppresses publication when the transition throws', async () => {
    const gameId = 'discard-rollback';
    const live = makeEntry();
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);
    const before = {
      hand: [...live.state.players[0].hand],
      discard: [...live.state.players[0].discard],
      logs: structuredClone(live.logs),
      revision: live.revision,
    };
    jest.spyOn(Date, 'now').mockImplementation(() => { throw new Error('injected after discard mutation'); });

    const response = await request(app).post(`/api/game/${gameId}/discard`).send({ cardId: 'discard-me' });

    expect(response.status).toBe(500);
    expect(games.get(gameId)).toBe(live);
    expect(live.state.players[0].hand).toEqual(before.hand);
    expect(live.state.players[0].discard).toEqual(before.discard);
    expect(live.logs).toEqual(before.logs);
    expect(live.revision).toBe(before.revision);
    expect(broadcasts).toEqual([]);
  });

  it('refuses a disallowed phase without side effects and preserves its error code', async () => {
    const gameId = 'discard-phase-refusal';
    const live = makeEntry('draw');
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);

    const response = await request(app).post(`/api/game/${gameId}/discard`).send({ cardId: 'discard-me' });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: 'discard_not_in_action_or_end_turn' });
    expect(games.get(gameId)).toBe(live);
    expect(live.state.players[0].hand).toEqual(['discard-me']);
    expect(live.state.players[0].discard).toEqual(['old-discard']);
    expect(live.logs).toHaveLength(1);
    expect(live.revision).toBe(7);
    expect(broadcasts).toEqual([]);
  });

  it('refuses a card outside the current player hand without side effects and preserves its error code', async () => {
    const gameId = 'discard-card-refusal';
    const live = makeEntry();
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);

    const response = await request(app).post(`/api/game/${gameId}/discard`).send({ cardId: 'other-card' });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: 'card_not_in_hand' });
    expect(games.get(gameId)).toBe(live);
    expect(live.state.players[0].hand).toEqual(['discard-me']);
    expect(live.state.players[0].discard).toEqual(['old-discard']);
    expect(live.state.players[1].hand).toEqual(['other-card']);
    expect(live.logs).toHaveLength(1);
    expect(live.revision).toBe(7);
    expect(broadcasts).toEqual([]);
  });
});
