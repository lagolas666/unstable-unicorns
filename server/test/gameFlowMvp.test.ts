import request from 'supertest';
import app from '../src/testApp';
import { games } from '../src/gameStore';
import { createGameFlow, transitionGameFlow, advanceGameFlowStep, PLAYTEST_MVP_EFFECTS } from '../src/engine/gameFlow';
import { player, gameState, baseTurn, unicorn } from './helpers/state';

function mvpState(over: Record<string, any> = {}) {
  const currentPlayerId = over.currentPlayerId ?? 'p1';
  const state = gameState({
    players: over.players ?? [player({ id: 'p1', hand: over.hand ?? ['basic'], stable: over.stable ?? [] }), player({ id: 'p2', hand: [], stable: over.p2Stable ?? [] })],
    cards: over.cards ?? { basic: { id: 'basic', name: 'Basic', type: 'basic_unicorn', effects: [] }, top: unicorn('top'), spare: unicorn('spare') },
    turn: over.turn ?? baseTurn(currentPlayerId, over.phase ?? 'action', over.hasDrawn ?? true),
    deck: over.deck ?? ['spare', 'spare', 'top'],
    discard: over.discard ?? [],
  });
  return { ...state, ruleset: 'playtest_mvp', flow: over.flow ?? createGameFlow('active_turn', currentPlayerId) } as any;
}

function snapshot(gameId: string): string {
  const entry = games.get(gameId)!;
  return JSON.stringify({ state: entry.state, pending: entry.pending, logs: entry.logs });
}

async function seed(state: any): Promise<string> {
  const response = await request(app).post('/api/game/test/create').send({ state });
  expect(response.status).toBe(200);
  return response.body.id;
}

afterEach(() => {
  for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
  games.clear();
});

describe('server-authoritative playtest MVP game flow', () => {
  it('keeps the production playtest deck and initial deal inside the explicit MVP allowlist', async () => {
    const response = await request(app).post('/api/game').send({
      ruleset: 'playtest_mvp',
      players: [{ id: 'mvp-a' }, { id: 'mvp-b' }],
    });
    expect(response.status).toBe(201);
    const { state } = response.body;
    const allowedBasic = (card: any) => card.type === 'basic_unicorn' && (!card.effects || card.effects.length === 0);
    const allowedNursery = (card: any) => card.type === 'baby_unicorn' && card.source_zone === 'nursery_only' && (!card.effects || card.effects.length === 0);
    expect(state.ruleset).toBe('playtest_mvp');
    expect(state.flow).toMatchObject({ stage: 'active_turn', activePlayerId: 'mvp-a', operationId: 0, step: null });
    expect(state.players.map((p: any) => p.hand)).toEqual([expect.arrayContaining(state.players[0].hand), expect.arrayContaining(state.players[1].hand)]);
    expect(state.players.every((p: any) => p.hand.length === 5 && p.stable.length === 1 && allowedNursery(state.cards[p.stable[0]]))).toBe(true);
    expect(state.deck.every((id: string) => allowedBasic(state.cards[id]))).toBe(true);
    expect(state.players.every((p: any) => p.hand.every((id: string) => allowedBasic(state.cards[id])))).toBe(true);
    expect(state.nursery.every((id: string) => allowedNursery(state.cards[id]))).toBe(true);
  });

  it('requires active-player identity and exactly one official draw before a Basic Unicorn play', async () => {
    const id = await seed(mvpState({ phase: 'begin_turn', hasDrawn: false }));
    const before = snapshot(id);
    const missingActor = await request(app).post(`/api/game/${id}/play`).send({ cardId: 'basic' });
    expect(missingActor.status).toBe(400);
    expect(snapshot(id)).toBe(before);
    const wrongActor = await request(app).post(`/api/game/${id}/play`).send({ cardId: 'basic', playerId: 'p2' });
    expect(wrongActor.status).toBe(400);
    expect(snapshot(id)).toBe(before);
    const premature = await request(app).post(`/api/game/${id}/play`).send({ cardId: 'basic', playerId: 'p1' });
    expect(premature.status).toBe(400);
    expect(snapshot(id)).toBe(before);

    const draw = await request(app).post(`/api/game/${id}/draw`).send({ playerId: 'p1' });
    expect(draw.status).toBe(200);
    expect(draw.body.turn).toMatchObject({ phase: 'action', has_drawn: true });
    expect(draw.body.players[0].hand).toContain('top');
    expect(draw.body.flow).toMatchObject({ stage: 'active_turn', activePlayerId: 'p1' });

    const secondDraw = await request(app).post(`/api/game/${id}/draw`).send({ playerId: 'p1' });
    expect(secondDraw.status).toBe(400);
    expect(games.get(id)!.state.players[0].hand.filter((cardId) => cardId === 'top')).toHaveLength(1);
  });

  it('plays the ordered Basic Unicorn program once and rejects unsupported cards before mutation', async () => {
    const id = await seed(mvpState({
      hand: ['basic', 'spell'],
      cards: {
        basic: { id: 'basic', name: 'Basic', type: 'basic_unicorn', effects: [] },
        spell: { id: 'spell', name: 'Spell', type: 'magic', effects: [{ trigger: 'immediate', actions: [{ kind: 'draw' }] }] },
        top: unicorn('top'),
      },
    }));
    const before = JSON.stringify({ state: games.get(id)!.state, logs: games.get(id)!.logs });
    const refused = await request(app).post(`/api/game/${id}/play`).send({ cardId: 'spell', playerId: 'p1' });
    expect(refused.status).toBe(400);
    expect(JSON.stringify({ state: games.get(id)!.state, logs: games.get(id)!.logs })).toBe(before);

    expect(PLAYTEST_MVP_EFFECTS.basic_unicorn.map((step) => step.kind)).toEqual(['move_card', 'check_win']);
    const played = await request(app).post(`/api/game/${id}/play`).send({ cardId: 'basic', playerId: 'p1' });
    expect(played.status).toBe(200);
    expect(played.body.players[0].hand).toEqual(['spell']);
    expect(played.body.players[0].stable).toEqual(['basic']);
    expect(played.body.flow).toMatchObject({ stage: 'active_turn', activePlayerId: 'p1', operationId: 1, step: null, resolvedOperationIds: [1] });
    expect(games.get(id)!.logs.filter((log) => log.type === 'play')).toHaveLength(1);
  });

  it('passes the turn only for the active player, then starts a new authoritative turn', async () => {
    const id = await seed(mvpState({ phase: 'action', hasDrawn: true }));
    const before = snapshot(id);
    const wrong = await request(app).post(`/api/game/${id}/endTurn`).send({ playerId: 'p2' });
    expect(wrong.status).toBe(400);
    expect(snapshot(id)).toBe(before);

    const passed = await request(app).post(`/api/game/${id}/endTurn`).send({ playerId: 'p1' });
    expect(passed.status).toBe(200);
    expect(passed.body.turn).toMatchObject({ currentPlayerId: 'p2', phase: 'begin_turn', has_drawn: false });
    expect(passed.body.flow).toMatchObject({ stage: 'active_turn', activePlayerId: 'p2' });
    expect(games.get(id)!.logs.filter((log) => log.type === 'end')).toHaveLength(1);
  });

  it('does not allow a client to open instant-reaction or unsupported-action endpoints in MVP', async () => {
    const id = await seed(mvpState({ hand: ['basic', 'instant'], cards: {
      basic: { id: 'basic', name: 'Basic', type: 'basic_unicorn', effects: [] },
      instant: { id: 'instant', name: 'Neigh', type: 'instant', effects: [] },
      top: unicorn('top'),
    } }));
    const react = await request(app).post(`/api/game/${id}/react/neigh`).send({ byPlayerId: 'p2', instantCardId: 'instant' });
    expect(react.status).toBe(400);
    expect(react.body.code).toBe('action_not_available_in_playtest_mvp');
    expect(games.get(id)!.state.players[1].hand).not.toContain('instant');
  });

  it('enforces explicit FSM transition, step order, and one completion per operation', () => {
    const state = mvpState() as any;
    transitionGameFlow(state, 'card_play_started', 'p1');
    transitionGameFlow(state, 'effect_resolution_started', 'p1');
    advanceGameFlowStep(state, 1, 0);
    expect(() => advanceGameFlowStep(state, 1, 0)).toThrow('stale or already resolved');
    advanceGameFlowStep(state, 1, 1);
    transitionGameFlow(state, 'effect_resolution_completed', 'p1');
    transitionGameFlow(state, 'card_play_completed', 'p1');
    expect(() => transitionGameFlow(state, 'card_play_completed', 'p1')).toThrow('Illegal game flow transition');
    expect(state.flow.resolvedOperationIds).toEqual([1]);
  });
});
