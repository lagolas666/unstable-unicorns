import request from 'supertest';
import app from '../src/testApp';
import { games } from '../src/gameStore';
import { createGame, getState, resolvePending } from './helpers/api';
import { baseTurn, gameState, player, unicorn } from './helpers/state';

const ACTOR = 'DRAW_ACTOR';
const OWNER_A = 'DRAW_OWNER_A';
const OWNER_B = 'DRAW_OWNER_B';
const REACTION_A = 'DRAW_REACTION_A';
const REACTION_B = 'DRAW_REACTION_B';
const TOP_CARD = 'DRAW_TOP_CARD';

const drawReaction = (id: string) => ({
  id,
  type: 'upgrade',
  effects: [{ trigger: 'on_opponent_would_draw', optional: true, actions: [] }],
});

afterEach(() => {
  for (const entry of games.values()) {
    if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
  }
  games.clear();
});

test('resolvePending responds with committed queued reaction, then bare committed GameState', async () => {
  const players = [
    player({ id: ACTOR }),
    player({ id: OWNER_A, stable: [REACTION_A] }),
    player({ id: OWNER_B, stable: [REACTION_B] }),
  ];
  const state = gameState({
    players,
    cards: {
      [REACTION_A]: drawReaction(REACTION_A),
      [REACTION_B]: drawReaction(REACTION_B),
      [TOP_CARD]: unicorn(TOP_CARD),
    },
    turn: baseTurn(ACTOR),
  });
  state.deck = [TOP_CARD];
  state.turn.phase = 'begin_turn';
  state.turn.has_drawn = false;
  const gameId = await createGame(state);

  const opened = await request(app).post(`/api/game/${gameId}/draw`).send({ playerId: ACTOR });
  expect(opened.status).toBe(200);
  const firstOwner = (games.get(gameId) as any).pending.actorId as string;
  expect([OWNER_A, OWNER_B]).toContain(firstOwner);

  const first = await resolvePending(gameId, { confirm: true, byPlayerId: firstOwner });
  expect(first.status).toBe(200);
  expect(first.body.pending?.kind).toBe('trigger_effect');
  expect(first.body.pending.actorId).not.toBe(firstOwner);
  expect(first.body.state).toEqual((games.get(gameId) as any).state);

  const second = await resolvePending(gameId, { confirm: true, byPlayerId: first.body.pending.actorId });
  expect(second.status).toBe(200);
  expect(second.body.pending).toBeUndefined();
  const after = await getState(gameId);
  expect(second.body).toEqual(after);
  expect(after.players.find((candidate: any) => candidate.id === ACTOR).hand).toContain(TOP_CARD);
  expect(after.deck).toEqual([]);
  expect((games.get(gameId) as any).deferredDraw).toBeUndefined();
});
