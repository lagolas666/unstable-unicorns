import express from 'express';
import request from 'supertest';
import { games } from '../src/gameStore';
import { registerSocketHandlers } from '../src/socket/handlers';
import * as executor from '../src/engine/executor';
import testHelpersRouter from '../src/routes/testHelpers';

type Broadcast = {
  room: string;
  event: string;
  payload: any;
  revision: number | undefined;
  committedEntry: boolean;
};

class FakeIo {
  connectionHandler: ((socket: FakeSocket) => void) | null = null;
  broadcasts: Broadcast[] = [];

  on(event: string, handler: (socket: FakeSocket) => void) {
    if (event === 'connection') this.connectionHandler = handler;
    return this;
  }

  to(room: string) {
    return {
      emit: (event: string, payload: any) => {
        const gameId = room.slice('game:'.length);
        const committed = games.get(gameId);
        this.broadcasts.push({
          room,
          event,
          payload: structuredClone(payload),
          revision: committed?.revision,
          committedEntry: !!committed && committed.pending === null,
        });
      },
    };
  }

  connect(socket: FakeSocket) {
    if (!this.connectionHandler) throw new Error('Socket handlers were not registered');
    this.connectionHandler(socket);
    return socket;
  }
}

class FakeSocket {
  handlers = new Map<string, (...args: any[]) => void>();

  on(event: string, handler: (...args: any[]) => void) {
    this.handlers.set(event, handler);
    return this;
  }

  join() { return this; }
  leave() { return this; }
  emit() { return this; }
  to() { return { emit: () => undefined }; }

  trigger(event: string, payload: any): Promise<any> {
    const handler = this.handlers.get(event);
    if (!handler) return Promise.reject(new Error(`Socket handler not registered: ${event}`));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Socket ack timed out: ${event}`)), 2000);
      try {
        handler(payload, (ack: any) => {
          clearTimeout(timer);
          resolve(ack);
        });
      } catch (error) {
        clearTimeout(timer);
        reject(error);
      }
    });
  }
}

const app = express();
app.use(express.json());
app.use('/api/game', testHelpersRouter);
const io = new FakeIo();
(app as any).set('io', io);
registerSocketHandlers(io as any);
const socket = io.connect(new FakeSocket());

const PLAYER = 'HAND_LIMIT_SOCKET_PLAYER';
const NEXT_PLAYER = 'HAND_LIMIT_SOCKET_NEXT_PLAYER';
const HAND = Array.from({ length: 8 }, (_, index) => `HAND_LIMIT_SOCKET_CARD_${index + 1}`);
const SELECTED = HAND[2];

function handLimitState() {
  const cards: Record<string, any> = {};
  for (const id of HAND) cards[id] = { id, type: 'upgrade', name: id, effects: [] };
  cards.HAND_LIMIT_SOCKET_UNICORN = {
    id: 'HAND_LIMIT_SOCKET_UNICORN',
    type: 'basic_unicorn',
    name: 'Neutral hand-limit socket unicorn',
    effects: [],
  };
  return {
    players: [
      { id: PLAYER, hand: [...HAND], stable: ['HAND_LIMIT_SOCKET_UNICORN'], discard: [], nursery: [], flags: {} },
      { id: NEXT_PLAYER, hand: [], stable: [], discard: [], nursery: [], flags: {} },
    ],
    cards,
    turn: { number: 1, currentPlayerId: PLAYER, phase: 'action', action_points: 1, has_drawn: true, skippedPhases: [] },
    deck: ['HAND_LIMIT_SOCKET_DECK_1', 'HAND_LIMIT_SOCKET_DECK_2'],
    discard: [],
    nursery: [],
    flags: {},
  };
}

async function openSocketHandLimitWindow(): Promise<string> {
  const created = await request(app).post('/api/game/test/create').send({ state: handLimitState() });
  expect(created.status).toBe(200);
  const gameId = created.body.id as string;

  const ack = await socket.trigger('end_turn', { gameId, playerId: PLAYER });
  expect(ack).toMatchObject({ ok: true, pending: { kind: 'await_choice', purpose: 'hand_limit', chooserId: PLAYER } });
  expect(games.get(gameId)?.pending).toMatchObject({ kind: 'await_choice', purpose: 'hand_limit', chooserId: PLAYER });
  io.broadcasts = [];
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

test('socket hand_limit resolution rolls back after the selected card was moved to discard', async () => {
  const gameId = await openSocketHandLimitWindow();
  const live = games.get(gameId)!;
  const before = {
    state: structuredClone(live.state),
    pending: structuredClone(live.pending),
    logs: structuredClone(live.logs),
    revision: live.revision,
    pendingTimeout: live.pendingTimeout,
  };

  const original = executor.maybeInterceptMagicToHand;
  let mutationObserved = false;
  jest.spyOn(executor, 'maybeInterceptMagicToHand').mockImplementation((ctx, chooser, cardId) => {
    original(ctx, chooser, cardId);
    mutationObserved = cardId === SELECTED
      && !chooser.hand.includes(SELECTED)
      && chooser.discard.includes(SELECTED);
    if (mutationObserved) throw new Error('injected socket hand_limit failure after selected card mutation');
  });
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

  const ack = await socket.trigger('resolve_pending', { gameId, playerId: PLAYER, cardId: SELECTED });

  expect(mutationObserved).toBe(true);
  expect(ack).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
  expect(consoleError).toHaveBeenCalled();
  expect(games.get(gameId)).toBe(live);
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(live.pendingTimeout).toBe(before.pendingTimeout);
  expect(io.broadcasts).toEqual([]);
});

test('socket hand_limit resolution commits discard and turn handoff with committed-only broadcasts', async () => {
  const gameId = await openSocketHandLimitWindow();
  const live = games.get(gameId)!;
  const before = {
    state: structuredClone(live.state),
    pending: structuredClone(live.pending),
    logs: structuredClone(live.logs),
    revision: live.revision,
    pendingTimeout: live.pendingTimeout,
  };

  const original = executor.maybeInterceptMagicToHand;
  let mutationSnapshot: any;
  jest.spyOn(executor, 'maybeInterceptMagicToHand').mockImplementation((ctx, chooser, cardId) => {
    original(ctx, chooser, cardId);
    if (cardId === SELECTED) {
      mutationSnapshot = {
        hand: [...chooser.hand],
        discard: [...chooser.discard],
        liveEntryUnchanged: games.get(gameId) === live,
        liveStateUnchanged: JSON.stringify(live.state) === JSON.stringify(before.state),
        livePendingUnchanged: JSON.stringify(live.pending) === JSON.stringify(before.pending),
        liveLogsUnchanged: JSON.stringify(live.logs) === JSON.stringify(before.logs),
        liveRevisionUnchanged: live.revision === before.revision,
        liveTimerUnchanged: live.pendingTimeout === before.pendingTimeout,
        broadcasts: structuredClone(io.broadcasts),
      };
    }
  });

  const ack = await socket.trigger('resolve_pending', { gameId, playerId: PLAYER, cardId: SELECTED });

  expect(mutationSnapshot).toMatchObject({
    hand: HAND.filter(cardId => cardId !== SELECTED),
    discard: [SELECTED],
    liveEntryUnchanged: true,
    liveStateUnchanged: true,
    livePendingUnchanged: true,
    liveLogsUnchanged: true,
    liveRevisionUnchanged: true,
    liveTimerUnchanged: true,
    broadcasts: [],
  });
  expect(ack).toMatchObject({ ok: true, pending: null });
  const committed = games.get(gameId)!;
  expect(committed).not.toBe(live);
  expect(ack.state).toEqual(committed.state);
  expect(ack.logs).toEqual(committed.logs.slice(-100));
  const player = committed.state.players.find((candidate: any) => candidate.id === PLAYER)!;
  expect(player.hand).toEqual(HAND.filter(cardId => cardId !== SELECTED));
  expect(player.discard).toEqual([SELECTED]);
  expect(committed.state.turn.currentPlayerId).toBe(NEXT_PLAYER);
  expect(committed.pending).toBeNull();
  expect(committed.revision).toBe((before.revision ?? 0) + 1);

  expect(io.broadcasts.map(({ event }) => event)).toEqual(['state_update', 'pending_update', 'logs_update']);
  expect(io.broadcasts.every(({ room }) => room === `game:${gameId}`)).toBe(true);
  expect(io.broadcasts.every(({ revision, committedEntry }) => revision === committed.revision && committedEntry)).toBe(true);
  expect(io.broadcasts[0].payload).toEqual(committed.state);
  expect(io.broadcasts[1].payload).toBeNull();
  expect(io.broadcasts[2].payload).toEqual(committed.logs.slice(-100));
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(live.pendingTimeout).toBe(before.pendingTimeout);
});
