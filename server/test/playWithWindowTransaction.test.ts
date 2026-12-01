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

function makeEntry(phase = 'action'): GameEntry {
  return {
    state: gameState({
      players: [
        player({ id: 'active', hand: ['window-card'] }),
        player({ id: 'other', hand: ['other-card'] }),
      ],
      cards: { 'window-card': { id: 'window-card', type: 'upgrade', effects: [] } },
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

describe('POST /api/game/:id/playWithWindow transaction', () => {
  beforeEach(() => games.clear());
  afterEach(() => {
    for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
    games.clear();
    jest.restoreAllMocks();
  });

  it('commits pending and log before publishing, then installs the resolution timer', async () => {
    const gameId = 'play-window-commit';
    const live = makeEntry();
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);
    const timerSchedule: Array<{ committed: boolean; revision: number | undefined }> = [];
    const originalSetTimeout = global.setTimeout;
    jest.spyOn(global, 'setTimeout').mockImplementation(((callback: (...args: any[]) => void, ...args: any[]) => {
      timerSchedule.push({ committed: games.get(gameId) !== live, revision: games.get(gameId)?.revision });
      return originalSetTimeout(callback, ...args);
    }) as any);

    const response = await request(app).post(`/api/game/${gameId}/playWithWindow`).send({ cardId: 'window-card' });

    expect(response.status).toBe(200);
    const committed = games.get(gameId)!;
    expect(committed).not.toBe(live);
    expect(committed.pending).toMatchObject({
      kind: 'play', actorId: 'active', cardId: 'window-card', cancelLevel: 0, revision: 8, status: 'open',
    });
    expect(committed.pendingTimeout).toBeDefined();
    expect(committed.logs).toHaveLength(2);
    expect(committed.logs[1]).toMatchObject({ type: 'play', playerId: 'active', details: { pending: 'play', cardId: 'window-card' } });
    expect(committed.revision).toBe(8);
    expect(response.body).toEqual({ pending: committed.pending, state: committed.state });
    expect(broadcasts.map(({ event, committed: wasCommitted, revision }) => ({ event, committed: wasCommitted, revision }))).toEqual([
      { event: 'pending_update', committed: true, revision: 8 },
      { event: 'logs_update', committed: true, revision: 8 },
    ]);
    expect(broadcasts.map(({ payload }) => payload)).toEqual([committed.pending, committed.logs]);
    expect(timerSchedule).toEqual([{ committed: true, revision: 8 }]);
    expect(live.pending).toBeNull();
    expect(live.logs).toHaveLength(1);
  });

  it('rolls back pending and log mutations without changing live state, timer, or broadcasts on failure', async () => {
    const gameId = 'play-window-rollback';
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
    let nowCalls = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => {
      nowCalls += 1;
      if (nowCalls === 3) throw new Error('injected failure after pending and log mutations');
      return 1000;
    });

    const response = await request(app).post(`/api/game/${gameId}/playWithWindow`).send({ cardId: 'window-card' });

    expect(response.status).toBe(500);
    expect(games.get(gameId)).toBe(live);
    expect(live.state).toEqual(before.state);
    expect(live.pending).toEqual(before.pending);
    expect(live.logs).toEqual(before.logs);
    expect(live.revision).toBe(before.revision);
    expect(live.pendingTimeout).toBe(before.timer);
    expect(broadcasts).toEqual([]);
  });

  it('refuses a disallowed phase without side effects and preserves its error code', async () => {
    const gameId = 'play-window-phase-refusal';
    const live = makeEntry('draw');
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);

    const response = await request(app).post(`/api/game/${gameId}/playWithWindow`).send({ cardId: 'window-card' });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: 'not_in_action_phase' });
    expect(games.get(gameId)).toBe(live);
    expect(live.pending).toBeNull();
    expect(live.logs).toHaveLength(1);
    expect(live.revision).toBe(7);
    expect(broadcasts).toEqual([]);
  });

  it('refuses a card outside the current player hand without side effects and preserves its error code', async () => {
    const gameId = 'play-window-card-refusal';
    const live = makeEntry();
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);

    const response = await request(app).post(`/api/game/${gameId}/playWithWindow`).send({ cardId: 'other-card' });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: 'card_not_in_hand' });
    expect(games.get(gameId)).toBe(live);
    expect(live.pending).toBeNull();
    expect(live.logs).toHaveLength(1);
    expect(live.revision).toBe(7);
    expect(broadcasts).toEqual([]);
  });
});
