import express from 'express';
import request from 'supertest';
import app from '../src/testApp';
import { games } from '../src/gameStore';
import { registerSocketHandlers } from '../src/socket/handlers';
import { createGameFlow, PLAYTEST_MVP_EFFECTS } from '../src/engine/gameFlow';
import { gameState, player, baseTurn, unicorn } from './helpers/state';

type FakeSocketHandler = (...args: any[]) => void;

class FakeIo {
  private connectionHandler: ((socket: FakeSocket) => void) | null = null;

  on(event: string, handler: (socket: FakeSocket) => void) {
    if (event === 'connection') this.connectionHandler = handler;
    return this;
  }

  to(_room: string) {
    return { emit: (_event: string, _payload: any) => undefined };
  }

  connect(socket: FakeSocket) {
    if (!this.connectionHandler) throw new Error('Socket connection handler is not registered');
    this.connectionHandler(socket);
    return socket;
  }
}

class FakeSocket {
  readonly handlers = new Map<string, FakeSocketHandler>();
  readonly rooms = new Set<string>();

  constructor(readonly id: string) {}

  on(event: string, handler: FakeSocketHandler) {
    this.handlers.set(event, handler);
    return this;
  }

  join(room: string) { this.rooms.add(room); }
  leave(room: string) { this.rooms.delete(room); }
  emit() { return this; }
  to() { return { emit: () => undefined }; }

  trigger(event: string, payload: any): Promise<any> {
    const handler = this.handlers.get(event);
    if (!handler) return Promise.reject(new Error(`Socket handler "${event}" is not registered`));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Socket ack timeout for "${event}"`)), 2000);
      try {
        handler(payload, (response: any) => {
          clearTimeout(timer);
          resolve(response);
        });
      } catch (error) {
        clearTimeout(timer);
        reject(error);
      }
    });
  }
}

const io = new FakeIo();
(app as express.Application).set('io', io);

function makeMvpState(options: {
  phase?: 'begin_turn' | 'action';
  hasDrawn?: boolean;
  p1Hand?: string[];
  p1Stable?: string[];
  deck?: string[];
  p2Stable?: string[];
  cards?: Record<string, any>;
} = {}) {
  const cards: Record<string, any> = {
    basic: { id: 'basic', name: 'Basic Unicorn', type: 'basic_unicorn', effects: [] },
    drawn: { id: 'drawn', name: 'Drawn Basic', type: 'basic_unicorn', effects: [] },
    ...options.cards,
  };
  return {
    ...gameState({
      players: [
        player({ id: 'p1', hand: options.p1Hand ?? ['basic'], stable: options.p1Stable ?? [] }),
        player({ id: 'p2', hand: [], stable: options.p2Stable ?? [] }),
      ],
      cards,
      turn: baseTurn('p1', options.phase ?? 'action', options.hasDrawn ?? true),
      deck: options.deck ?? ['spare', 'drawn'],
      discard: [],
    }),
    ruleset: 'playtest_mvp',
    flow: createGameFlow('active_turn', 'p1'),
  } as any;
}

async function seed(state: any): Promise<string> {
  const created = await request(app).post('/api/game/test/create').send({ state });
  expect(created.status).toBe(200);
  return created.body.id;
}

function snapshot(gameId: string): string {
  const entry = games.get(gameId)!;
  return JSON.stringify({ state: entry.state, pending: entry.pending, logs: entry.logs });
}

afterEach(() => {
  for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
  games.clear();
  (app as express.Application).set('io', null);
});

describe('playtest MVP transition regression contract', () => {
  it('completes a normal official draw → Basic Unicorn play/effect → turn-pass cycle', async () => {
    const gameId = await seed(makeMvpState({ phase: 'begin_turn', hasDrawn: false }));
    expect(PLAYTEST_MVP_EFFECTS.basic_unicorn).toEqual([
      { kind: 'move_card', from: 'hand', to: 'stable', owner: 'active_player' },
      { kind: 'check_win' },
    ]);

    const draw = await request(app).post(`/api/game/${gameId}/draw`).send({ playerId: 'p1' });
    expect(draw.status).toBe(200);
    expect(draw.body.players[0].hand).toEqual(['basic', 'drawn']);
    expect(draw.body.turn).toMatchObject({ currentPlayerId: 'p1', phase: 'action', has_drawn: true });
    expect(draw.body.flow).toMatchObject({ stage: 'active_turn', activePlayerId: 'p1' });

    const play = await request(app).post(`/api/game/${gameId}/play`).send({ playerId: 'p1', cardId: 'basic' });
    expect(play.status).toBe(200);
    expect(play.body.players[0].hand).toEqual(['drawn']);
    expect(play.body.players[0].stable).toEqual(['basic']);
    expect(play.body.flow).toMatchObject({
      stage: 'active_turn', activePlayerId: 'p1', operationId: 1, step: null, resolvedOperationIds: [1],
    });

    const passed = await request(app).post(`/api/game/${gameId}/endTurn`).send({ playerId: 'p1' });
    expect(passed.status).toBe(200);
    expect(passed.body.turn).toMatchObject({ currentPlayerId: 'p2', phase: 'begin_turn', has_drawn: false });
    expect(passed.body.flow).toMatchObject({ stage: 'active_turn', activePlayerId: 'p2' });
    expect(games.get(gameId)!.logs.map((log) => log.type)).toEqual(['draw', 'play', 'end']);
  });

  it('completes the win-check effect once and rejects all further actions after the game ends', async () => {
    const priorStable = Array.from({ length: 6 }, (_, index) => `prior-${index}`);
    const priorCards = Object.fromEntries(priorStable.map((id) => [id, unicorn(id)]));
    const gameId = await seed(makeMvpState({
      p1Stable: priorStable,
      cards: priorCards,
      deck: ['drawn'],
    }));

    const winningPlay = await request(app).post(`/api/game/${gameId}/play`).send({ playerId: 'p1', cardId: 'basic' });
    expect(winningPlay.status).toBe(200);
    expect(winningPlay.body.winnerId).toBe('p1');
    expect(winningPlay.body.players[0].stable).toEqual([...priorStable, 'basic']);
    expect(winningPlay.body.players[0].hand).toEqual([]);
    expect(winningPlay.body.flow).toMatchObject({
      stage: 'finished', activePlayerId: null, operationId: 1, step: null, resolvedOperationIds: [1],
    });
    expect(games.get(gameId)!.logs.filter((log) => log.type === 'play')).toHaveLength(1);

    const afterWin = snapshot(gameId);
    const replay = await request(app).post(`/api/game/${gameId}/play`).send({ playerId: 'p1', cardId: 'basic' });
    expect(replay.status).toBe(409);
    expect(replay.body).toMatchObject({ gameOver: true, winnerId: 'p1' });
    expect(snapshot(gameId)).toBe(afterWin);
  });

  it('is idempotent under replay of an already successful non-winning play', async () => {
    const gameId = await seed(makeMvpState());
    const first = await request(app).post(`/api/game/${gameId}/play`).send({ playerId: 'p1', cardId: 'basic' });
    expect(first.status).toBe(200);
    const committed = snapshot(gameId);

    const replay = await request(app).post(`/api/game/${gameId}/play`).send({ playerId: 'p1', cardId: 'basic' });
    expect(replay.status).toBe(400);
    expect(snapshot(gameId)).toBe(committed);
    expect(games.get(gameId)!.state.players[0].stable.filter((id) => id === 'basic')).toHaveLength(1);
    expect(games.get(gameId)!.logs.filter((log) => log.type === 'play')).toHaveLength(1);
  });

  it('rejects instant responses and response-chain requests in the vanilla MVP without mutation', async () => {
    const gameId = await seed(makeMvpState({ p1Hand: ['basic', 'neigh', 'counter'] , cards: {
      neigh: { id: 'neigh', type: 'instant', instant_subtype: 'neigh', effects: [] },
      counter: { id: 'counter', type: 'instant', instant_subtype: 'counter_neigh', effects: [] },
    } }));
    const before = snapshot(gameId);

    const firstResponse = await request(app).post(`/api/game/${gameId}/react/neigh`).send({ byPlayerId: 'p2', instantCardId: 'neigh' });
    const chainResponse = await request(app).post(`/api/game/${gameId}/react/counter_neigh`).send({ byPlayerId: 'p1', instantCardId: 'counter' });

    expect(firstResponse.status).toBe(400);
    expect(chainResponse.status).toBe(400);
    expect(firstResponse.body.code).toBe('action_not_available_in_playtest_mvp');
    expect(chainResponse.body.code).toBe('action_not_available_in_playtest_mvp');
    expect(snapshot(gameId)).toBe(before);
  });

  it('rejects an invalid actor and unsupported effect card before changing any game data', async () => {
    const gameId = await seed(makeMvpState({ p1Hand: ['basic', 'spell'], cards: {
      spell: { id: 'spell', type: 'magic', effects: [{ trigger: 'immediate', actions: [{ kind: 'draw' }] }] },
    } }));
    const before = snapshot(gameId);

    const wrongActor = await request(app).post(`/api/game/${gameId}/play`).send({ playerId: 'p2', cardId: 'basic' });

    expect(wrongActor.status).toBe(400);
    expect(snapshot(gameId)).toBe(before);
  });

  it('returns one authoritative current state after disconnect/reconnect, consistent with REST', async () => {
    (app as express.Application).set('io', io);
    registerSocketHandlers(io as any);
    const gameId = await seed(makeMvpState());
    const room = `game:${gameId}`;
    const firstSocket = io.connect(new FakeSocket('before-disconnect'));
    const firstJoin = await firstSocket.trigger('join_game', { gameId, playerId: 'p1' });
    expect(firstJoin.ok).toBe(true);
    expect(firstJoin.state.flow).toMatchObject({ stage: 'active_turn', operationId: 0 });

    await firstSocket.trigger('leave_game', { gameId });
    const played = await request(app).post(`/api/game/${gameId}/play`).send({ playerId: 'p1', cardId: 'basic' });
    expect(played.status).toBe(200);

    const reconnected = io.connect(new FakeSocket('after-reconnect'));
    const rejoined = await reconnected.trigger('join_game', { gameId, playerId: 'p1' });
    const rest = await request(app).get(`/api/game/${gameId}`);

    expect(rejoined.ok).toBe(true);
    expect(reconnected.rooms.has(room)).toBe(true);
    expect(rejoined.state).toEqual(rest.body);
    expect(rejoined.state).toEqual(games.get(gameId)!.state);
    expect(rejoined.state.flow).toMatchObject({ stage: 'active_turn', operationId: 1, resolvedOperationIds: [1] });
  });
});
