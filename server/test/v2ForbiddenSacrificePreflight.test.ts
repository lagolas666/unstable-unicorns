import express from 'express';
import request from 'supertest';
import gameRouter from '../src/routes/game';
import testHelpersRouter from '../src/routes/testHelpers';
import { games } from '../src/gameStore';

type Broadcast = { room: string; event: string; payload: any };

class FakeIo {
  broadcasts: Broadcast[] = [];

  to(room: string) {
    return {
      emit: (event: string, payload: any) => {
        this.broadcasts.push({ room, event, payload: structuredClone(payload) });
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

const ACTOR = 'V2_SACRIFICE_ACTOR';
const OWNER = 'V2_SACRIFICE_REACTION_OWNER';
const PLAY_CARD = 'V2_FORBIDDEN_SACRIFICE_PLAY';
const SACRIFICE_TARGET = 'V2_SACRIFICE_TARGET';
const REACTION_SOURCE = 'V2_ON_OPPONENT_SACRIFICES';
const DRAW_CARD = 'V2_OUTER_DRAW_CARD';

async function seedForbiddenSacrificePlay(): Promise<string> {
  const state = {
    players: [
      { id: ACTOR, deck: [], hand: [PLAY_CARD], discard: [], stable: [SACRIFICE_TARGET], nursery: [], field: [], action_points: 1 },
      { id: OWNER, deck: [], hand: [], discard: [], stable: [REACTION_SOURCE], nursery: [], field: [], action_points: 1 },
    ],
    cards: {
      [PLAY_CARD]: {
        id: PLAY_CARD,
        type: 'magic',
        effects: [{ trigger: 'on_play', actions: [
          { kind: 'sacrifice', targets: { scope: 'self', zone: 'stable', quantity: { value: 1 }, filters: { card_group: 'unicorn' } } },
          { kind: 'draw', targets: { scope: 'self', zone: 'deck', quantity: { value: 1 } } },
        ] }],
      },
      [SACRIFICE_TARGET]: { id: SACRIFICE_TARGET, type: 'basic_unicorn', effects: [] },
      [REACTION_SOURCE]: {
        id: REACTION_SOURCE,
        type: 'upgrade',
        effects: [{ trigger: 'on_opponent_sacrifices', optional: true, actions: [] }],
      },
      [DRAW_CARD]: { id: DRAW_CARD, type: 'basic_unicorn', effects: [] },
    },
    turn: { currentPlayerId: ACTOR, phase: 'action', has_drawn: true },
    deck: [DRAW_CARD],
    discard: [],
  };
  const created = await request(app).post('/api/game/test/create').send({ state });
  expect(created.status).toBe(200);
  return created.body.id as string;
}

beforeEach(() => {
  for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
  games.clear();
  io.broadcasts = [];
});

afterEach(() => {
  for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
  games.clear();
});

test('REST /play rejects a sacrifice-trigger path as BLOCKED before state, pending, logs, timer, revision, or broadcasts change', async () => {
  const gameId = await seedForbiddenSacrificePlay();
  const live = games.get(gameId)!;
  const before = {
    state: structuredClone(live.state),
    pending: structuredClone(live.pending),
    logs: structuredClone(live.logs),
    revision: live.revision,
    pendingTimeout: live.pendingTimeout,
  };
  io.broadcasts = [];

  const result = await request(app)
    .post(`/api/game/${gameId}/play`)
    .send({ cardId: PLAY_CARD, targets: [SACRIFICE_TARGET] });

  expect({
    status: result.status,
    code: result.body.code,
    messageType: typeof result.body.message,
    sameEntry: games.get(gameId) === live,
    stateUnchanged: JSON.stringify(live.state) === JSON.stringify(before.state),
    pendingUnchanged: JSON.stringify(live.pending) === JSON.stringify(before.pending),
    logsUnchanged: JSON.stringify(live.logs) === JSON.stringify(before.logs),
    revisionUnchanged: live.revision === before.revision,
    timerUnchanged: live.pendingTimeout === before.pendingTimeout,
    broadcasts: io.broadcasts.map(({ event }) => event),
  }).toEqual({
    status: 400,
    code: 'BLOCKED',
    messageType: 'string',
    sameEntry: true,
    stateUnchanged: true,
    pendingUnchanged: true,
    logsUnchanged: true,
    revisionUnchanged: true,
    timerUnchanged: true,
    broadcasts: [],
  });
});
