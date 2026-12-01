import express from 'express';
import request from 'supertest';
import gameRouter from '../src/routes/game';
import testHelpersRouter from '../src/routes/testHelpers';
import { games } from '../src/gameStore';
import * as executor from '../src/engine/executor';

type Broadcast = { room: string; event: string; payload: any; revision: number | undefined };

class FakeIo {
  broadcasts: Broadcast[] = [];

  to(room: string) {
    return {
      emit: (event: string, payload: any) => {
        const gameId = room.slice('game:'.length);
        this.broadcasts.push({ room, event, payload: structuredClone(payload), revision: games.get(gameId)?.revision });
      },
    };
  }
}

const app = express();
app.use(express.json());
app.use('/api/game', testHelpersRouter);
app.use('/api/game', gameRouter);
const io = new FakeIo();
(app as any).set('io', io);

const HAND = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'h8'];
const SELECTED = 'h3';

function gameState() {
  const cards: Record<string, any> = {};
  for (const id of HAND) cards[id] = { id, type: 'upgrade', name: id, effects: [] };
  cards.u1 = { id: 'u1', type: 'basic_unicorn', name: 'U1', effects: [] };
  return {
    players: [
      { id: 'p1', hand: [...HAND], stable: ['u1'], discard: [], nursery: [], flags: {} },
      { id: 'p2', hand: [], stable: [], discard: [], nursery: [], flags: {} },
    ],
    cards,
    turn: { number: 1, currentPlayerId: 'p1', phase: 'action', action_points: 1, has_drawn: true, skippedPhases: [] },
    deck: ['d1', 'd2', 'd3'],
    discard: [],
    nursery: [],
    flags: {},
  };
}

async function openHandLimitWindow(): Promise<string> {
  const created = await request(app).post('/api/game/test/create').send({ state: gameState() });
  expect(created.status).toBe(200);
  const gameId = created.body.id as string;

  const opened = await request(app).post(`/api/game/${gameId}/endTurn`);
  expect(opened.status).toBe(200);
  expect(opened.body.pending).toMatchObject({ kind: 'await_choice', purpose: 'hand_limit', chooserId: 'p1' });
  return gameId;
}

beforeEach(() => {
  for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
  games.clear();
  io.broadcasts = [];
});

afterEach(() => {
  for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
  games.clear();
  jest.restoreAllMocks();
});

test('REST hand_limit resolve rolls back after selected card was actually moved to discard', async () => {
  const gameId = await openHandLimitWindow();
  const live = games.get(gameId)!;
  const before = {
    state: structuredClone(live.state),
    pending: structuredClone(live.pending),
    logs: structuredClone(live.logs),
    revision: live.revision,
    pendingTimeout: live.pendingTimeout,
  };
  io.broadcasts = [];

  const original = executor.maybeInterceptMagicToHand;
  let movedCardObserved = false;
  jest.spyOn(executor, 'maybeInterceptMagicToHand').mockImplementation((ctx, chooser, cardId) => {
    original(ctx, chooser, cardId);
    movedCardObserved = cardId === SELECTED
      && !chooser.hand.includes(SELECTED)
      && chooser.discard.includes(SELECTED);
    if (movedCardObserved) throw new Error('injected hand_limit failure after selected card mutation');
  });

  const response = await request(app)
    .post(`/api/game/${gameId}/resolvePending`)
    .send({ cardId: SELECTED, byPlayerId: 'p1' });

  expect(movedCardObserved).toBe(true);
  expect(response.status).not.toBe(200);
  expect(games.get(gameId)).toBe(live);
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(live.pendingTimeout).toBe(before.pendingTimeout);
  expect(io.broadcasts).toEqual([]);
});

test('REST hand_limit resolve commits selected discard, ends turn and publishes once after commit', async () => {
  const gameId = await openHandLimitWindow();
  const live = games.get(gameId)!;
  const before = {
    state: structuredClone(live.state),
    pending: structuredClone(live.pending),
    logs: structuredClone(live.logs),
    revision: live.revision,
    pendingTimeout: live.pendingTimeout,
  };
  io.broadcasts = [];

  const response = await request(app)
    .post(`/api/game/${gameId}/resolvePending`)
    .send({ cardId: SELECTED, byPlayerId: 'p1' });

  expect(response.status).toBe(200);
  const committed = games.get(gameId)!;
  expect(committed).not.toBe(live);
  const p1 = committed.state.players.find(player => player.id === 'p1')!;
  expect(p1.hand).toHaveLength(7);
  expect(p1.hand).not.toContain(SELECTED);
  expect(p1.discard).toEqual([SELECTED]);
  expect(committed.state.turn.currentPlayerId).toBe('p2');
  expect(committed.pending).toBeNull();
  expect(committed.revision).toBe((before.revision ?? 0) + 1);

  expect(io.broadcasts.map(({ event }) => event)).toEqual(['state_update', 'pending_update', 'logs_update']);
  expect(io.broadcasts.every(({ room }) => room === `game:${gameId}`)).toBe(true);
  expect(io.broadcasts.every(({ revision }) => revision === committed.revision)).toBe(true);
  expect(io.broadcasts[0].payload).toEqual(committed.state);
  expect(io.broadcasts[1].payload).toBeNull();
  expect(io.broadcasts[2].payload).toEqual(committed.logs.slice(-100));
  expect(response.body).toEqual(committed.state);
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(live.pendingTimeout).toBe(before.pendingTimeout);
});
