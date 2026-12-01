import express from 'express';
import request from 'supertest';
import * as fs from 'fs';
import * as path from 'path';
import gameRouter from '../src/routes/game';
import testHelpersRouter from '../src/routes/testHelpers';
import { games } from '../src/gameStore';
import * as executor from '../src/engine/executor';

type Broadcast = { room: string; event: string; payload: any; revision: number | undefined };

class FakeIo {
  public broadcasts: Broadcast[] = [];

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

const PLAYER = 'PLAY_TX_PLAYER';
const OPPONENT = 'PLAY_TX_OPPONENT';
const POISON = 'unicorn_poison_spell';
const VICTIM = 'PLAY_TX_VICTIM';
const CATALOG_PATH = path.join(__dirname, '..', 'data', 'catalog.v2.json');
const rawCatalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
const catalog: any[] = Array.isArray(rawCatalog) ? rawCatalog : rawCatalog.cards || rawCatalog.data || [];
const poisonCard = catalog.find(card => String(card.id) === POISON);

async function openCatalogPlayPending(): Promise<string> {
  expect(poisonCard).toBeDefined();
  expect(poisonCard.effects).toEqual(expect.arrayContaining([
    expect.objectContaining({
      trigger: 'on_play',
      actions: expect.arrayContaining([expect.objectContaining({ kind: 'destroy' })]),
    }),
  ]));

  const state = {
    players: [
      { id: PLAYER, deck: [], hand: [POISON], discard: [], stable: [], nursery: [], field: [], action_points: 1 },
      { id: OPPONENT, deck: [], hand: [], discard: [], stable: [VICTIM], nursery: [], field: [], action_points: 1 },
    ],
    cards: {
      [POISON]: JSON.parse(JSON.stringify(poisonCard)),
      [VICTIM]: { id: VICTIM, type: 'basic_unicorn', effects: [] },
    },
    turn: { currentPlayerId: PLAYER, phase: 'action', has_drawn: true },
    deck: ['PLAY_TX_SAFE_DECK'],
    discard: [],
  };
  (state.cards as any).PLAY_TX_SAFE_DECK = { id: 'PLAY_TX_SAFE_DECK', type: 'basic_unicorn', effects: [] };

  const created = await request(app).post('/api/game/test/create').send({ state });
  expect(created.status).toBe(200);
  const gameId = created.body.id as string;
  const opened = await request(app)
    .post(`/api/game/${gameId}/play`)
    .send({ cardId: POISON, targets: [VICTIM] });
  expect(opened.status).toBe(200);
  expect(opened.body.pending).toMatchObject({ kind: 'play', actorId: PLAYER, cardId: POISON });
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

test('REST resolvePending rolls back a catalog on_play destroy after its real mutation fails', async () => {
  const gameId = await openCatalogPlayPending();
  const live = games.get(gameId)!;
  const before = {
    state: structuredClone(live.state),
    pending: structuredClone(live.pending),
    logs: structuredClone(live.logs),
    revision: live.revision,
    pendingTimeout: live.pendingTimeout,
  };
  io.broadcasts = [];

  const originalResolveEffect = executor.resolveEffect;
  let catalogDestroyObserved = false;
  jest.spyOn(executor, 'resolveEffect').mockImplementation(async (ctx, actor, sourceCardId, effect) => {
    const result = await originalResolveEffect(ctx, actor, sourceCardId, effect);
    if (sourceCardId === POISON && effect.trigger === 'on_play') {
      const victimOwner = ctx.state.players.find(player => player.id === OPPONENT)!;
      catalogDestroyObserved = !victimOwner.stable.includes(VICTIM)
        && victimOwner.discard.includes(VICTIM)
        && !ctx.state.players.find(player => player.id === PLAYER)!.hand.includes(POISON);
      if (catalogDestroyObserved) throw new Error('injected failure after catalog on_play destroy mutation');
    }
    return result;
  });
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

  const resolved = await request(app)
    .post(`/api/game/${gameId}/resolvePending`)
    .send({ byPlayerId: PLAYER });

  expect(catalogDestroyObserved).toBe(true);
  expect(resolved.status).toBe(500);
  expect(consoleError).toHaveBeenCalled();
  expect(games.get(gameId)).toBe(live);
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(live.pendingTimeout).toBe(before.pendingTimeout);
  expect(io.broadcasts).toEqual([]);
});

test('REST resolvePending commits catalog on_play destroy and publishes once after commit', async () => {
  const gameId = await openCatalogPlayPending();
  const live = games.get(gameId)!;
  const before = {
    state: structuredClone(live.state),
    pending: structuredClone(live.pending),
    logs: structuredClone(live.logs),
    revision: live.revision,
    pendingTimeout: live.pendingTimeout,
  };
  io.broadcasts = [];

  const originalResolveEffect = executor.resolveEffect;
  let destroySnapshot: any = null;
  jest.spyOn(executor, 'resolveEffect').mockImplementation(async (ctx, actor, sourceCardId, effect) => {
    const result = await originalResolveEffect(ctx, actor, sourceCardId, effect);
    if (sourceCardId === POISON && effect.trigger === 'on_play') {
      const workingPlayer = ctx.state.players.find(player => player.id === PLAYER)!;
      const workingOpponent = ctx.state.players.find(player => player.id === OPPONENT)!;
      destroySnapshot = {
        playerHand: [...workingPlayer.hand],
        playerDiscard: [...workingPlayer.discard],
        opponentStable: [...workingOpponent.stable],
        opponentDiscard: [...workingOpponent.discard],
        sameLiveEntry: games.get(gameId) === live,
        liveStateUnchanged: JSON.stringify(live.state) === JSON.stringify(before.state),
        livePendingUnchanged: JSON.stringify(live.pending) === JSON.stringify(before.pending),
        liveLogsUnchanged: JSON.stringify(live.logs) === JSON.stringify(before.logs),
        liveRevisionUnchanged: live.revision === before.revision,
        liveTimerUnchanged: live.pendingTimeout === before.pendingTimeout,
        broadcasts: structuredClone(io.broadcasts),
      };
    }
    return result;
  });

  const resolved = await request(app)
    .post(`/api/game/${gameId}/resolvePending`)
    .send({ byPlayerId: PLAYER });

  expect(destroySnapshot).toMatchObject({
    playerHand: [],
    playerDiscard: [],
    opponentStable: [],
    opponentDiscard: [VICTIM],
    sameLiveEntry: true,
    liveStateUnchanged: true,
    livePendingUnchanged: true,
    liveLogsUnchanged: true,
    liveRevisionUnchanged: true,
    liveTimerUnchanged: true,
    broadcasts: [],
  });
  expect(resolved.status).toBe(200);
  expect(resolved.body.pending).toBeUndefined();
  const committed = games.get(gameId)!;
  expect(committed).not.toBe(live);
  expect(committed.state).toEqual(resolved.body);
  const committedPlayer = committed.state.players.find(player => player.id === PLAYER)!;
  const committedOpponent = committed.state.players.find(player => player.id === OPPONENT)!;
  expect(committedPlayer.hand).not.toContain(POISON);
  expect(committed.state.discard).toContain(POISON);
  expect(committedOpponent.stable).not.toContain(VICTIM);
  expect(committedOpponent.discard).toContain(VICTIM);
  expect(committed.pending).toBeNull();
  expect(committed.revision).toBe((before.revision ?? 0) + 1);

  expect(io.broadcasts.map(({ event }) => event)).toEqual(['state_update', 'pending_update', 'logs_update']);
  expect(io.broadcasts.every(({ room }) => room === `game:${gameId}`)).toBe(true);
  expect(io.broadcasts.every(({ revision }) => revision === committed.revision)).toBe(true);
  expect(io.broadcasts[0].payload).toEqual(committed.state);
  expect(io.broadcasts[1].payload).toBeNull();
  expect(io.broadcasts[2].payload).toEqual(committed.logs.slice(-100));
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(live.pendingTimeout).toBe(before.pendingTimeout);
});

