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
        player({ id: 'active', hand: ['destroy-card'] }),
        player({ id: 'other', stable: ['victim'] }),
      ],
      cards: {
        'destroy-card': {
          id: 'destroy-card', type: 'magic', effects: [{ trigger: 'on_play', actions: [{ kind: 'destroy', targets: { scope: 'opponent', zone: 'stable' } }] }],
        },
        victim: { id: 'victim', type: 'basic_unicorn', effects: [] },
      },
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

describe('POST /api/game/:id/play transaction', () => {
  beforeEach(() => games.clear());
  afterEach(() => {
    for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
    games.clear();
    jest.restoreAllMocks();
  });

  it('commits pending and log before publishing and schedules its timer after commit', async () => {
    const gameId = 'play-transaction-commit';
    const live = makeEntry();
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);
    const timerSchedule: Array<{ committed: boolean; revision: number | undefined }> = [];
    const originalSetTimeout = global.setTimeout;
    jest.spyOn(global, 'setTimeout').mockImplementation(((callback: (...args: any[]) => void, ...args: any[]) => {
      if (games.get(gameId) !== live && games.get(gameId)?.pending) {
        timerSchedule.push({ committed: true, revision: games.get(gameId)?.revision });
      }
      return originalSetTimeout(callback, ...args);
    }) as any);

    const response = await request(app).post(`/api/game/${gameId}/play`).send({ cardId: 'destroy-card', targets: ['victim'] });

    expect(response.status).toBe(200);
    const committed = games.get(gameId)!;
    expect(committed).not.toBe(live);
    expect(committed.pending).toMatchObject({
      kind: 'play', actorId: 'active', cardId: 'destroy-card', cancelLevel: 0, revision: 8, status: 'open',
      prefill: { targets: ['victim'] },
    });
    expect(committed.pendingTimeout).toBeDefined();
    expect(committed.logs).toHaveLength(2);
    expect(committed.logs[1]).toMatchObject({ type: 'play', playerId: 'active', details: { pending: 'play', cardId: 'destroy-card' } });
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

  it('rolls back the pending mutation without changing live state, pending, log, revision, timer, or broadcasts', async () => {
    const gameId = 'play-transaction-rollback';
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
      if (nowCalls === 3) throw new Error('injected after pending mutation');
      return 1000;
    });
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const response = await request(app).post(`/api/game/${gameId}/play`).send({ cardId: 'destroy-card', targets: ['victim'] });

    expect(response.status).toBe(500);
    expect(games.get(gameId)).toBe(live);
    expect(live.state).toEqual(before.state);
    expect(live.pending).toEqual(before.pending);
    expect(live.logs).toEqual(before.logs);
    expect(live.revision).toBe(before.revision);
    expect(live.pendingTimeout).toBe(before.timer);
    expect(broadcasts).toEqual([]);
  });

  it('publishes direct-play state and logs only after committing', async () => {
    const gameId = 'play-transaction-direct';
    const live = makeEntry();
    live.state.cards['destroy-card'] = { id: 'destroy-card', type: 'basic_unicorn', effects: [] } as any;
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);

    const response = await request(app).post(`/api/game/${gameId}/play`).send({ cardId: 'destroy-card' });

    expect(response.status).toBe(200);
    const committed = games.get(gameId)!;
    expect(committed).not.toBe(live);
    expect(committed.pending).toBeNull();
    expect(committed.state.players[0].hand).toEqual([]);
    expect(committed.state.players[0].stable).toEqual(['destroy-card']);
    expect(committed.logs).toHaveLength(2);
    expect(committed.revision).toBe(8);
    expect(response.body).toEqual(committed.state);
    expect(broadcasts.map(({ event, committed: wasCommitted, revision }) => ({ event, committed: wasCommitted, revision }))).toEqual([
      { event: 'state_update', committed: true, revision: 8 },
      { event: 'logs_update', committed: true, revision: 8 },
    ]);
    expect(broadcasts.map(({ payload }) => payload)).toEqual([committed.state, committed.logs]);
    expect(live.state.players[0].hand).toEqual(['destroy-card']);
    expect(live.logs).toHaveLength(1);
  });

  it('refuses a play in the wrong phase without committing or publishing', async () => {
    const gameId = 'play-transaction-refusal';
    const live = makeEntry('draw');
    games.set(gameId, live);
    const broadcasts = installIo(gameId, live);

    const response = await request(app).post(`/api/game/${gameId}/play`).send({ cardId: 'destroy-card', targets: ['victim'] });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ message: 'Not in action phase' });
    expect(games.get(gameId)).toBe(live);
    expect(live.state.players[0].hand).toEqual(['destroy-card']);
    expect(live.pending).toBeNull();
    expect(live.logs).toHaveLength(1);
    expect(live.revision).toBe(7);
    expect(broadcasts).toEqual([]);
  });
});

