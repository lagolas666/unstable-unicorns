import express from 'express';
import request from 'supertest';
import { games } from '../src/gameStore';
import { registerSocketHandlers } from '../src/socket/handlers';
import * as executor from '../src/engine/executor';
import gameRouter from '../src/routes/game';
import testHelpersRouter from '../src/routes/testHelpers';

type Broadcast = {
  room: string;
  event: string;
  payload: any;
  revision: number | undefined;
  committedEntry: boolean;
  pending: any;
};

class FakeIo {
  public connectionHandler: ((socket: FakeSocket) => void) | null = null;
  public broadcasts: Broadcast[] = [];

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
          committedEntry: !!committed,
          pending: structuredClone(committed?.pending),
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
  public handlers = new Map<string, (...args: any[]) => void>();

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
app.use('/api/game', gameRouter);
const io = new FakeIo();
(app as any).set('io', io);
registerSocketHandlers(io as any);
const socket = io.connect(new FakeSocket());

const ACTOR = 'AWAIT_SOCKET_TX_ACTOR';
const CHOOSER = 'AWAIT_SOCKET_TX_CHOOSER';
const NEXT_CHOOSER = 'AWAIT_SOCKET_TX_NEXT_CHOOSER';
const SOURCE = 'AWAIT_SOCKET_TX_FORCE_DISCARD_SOURCE';
const SELECTED = 'AWAIT_SOCKET_TX_SELECTED';
const REMAINING = 'AWAIT_SOCKET_TX_REMAINING';
const NEXT_SELECTED = 'AWAIT_SOCKET_TX_NEXT_SELECTED';
const NEXT_REMAINING = 'AWAIT_SOCKET_TX_NEXT_REMAINING';

async function openEffectGeneratedAwaitChoice(quantity = 1, includeNextChooser = false): Promise<string> {
  const state = {
    players: [
      { id: ACTOR, deck: [], hand: [SOURCE], discard: [], stable: [], nursery: [], field: [], action_points: 1 },
      { id: CHOOSER, deck: [], hand: [SELECTED, REMAINING], discard: [], stable: [], nursery: [], field: [], action_points: 1 },
      ...(includeNextChooser ? [{ id: NEXT_CHOOSER, deck: [], hand: [NEXT_SELECTED, NEXT_REMAINING], discard: [], stable: [], nursery: [], field: [], action_points: 1 }] : []),
    ],
    cards: {
      [SOURCE]: {
        id: SOURCE,
        type: 'basic_unicorn',
        name: 'Neutral socket force-discard source',
        effects: [{
          trigger: 'on_enter_stable',
          actions: [{
            kind: 'force_discard',
            target: { scope: 'other', zone: 'hand', quantity: { value: quantity } },
          }],
        }],
      },
      [SELECTED]: { id: SELECTED, type: 'upgrade', effects: [] },
      [REMAINING]: { id: REMAINING, type: 'upgrade', effects: [] },
      [NEXT_SELECTED]: { id: NEXT_SELECTED, type: 'upgrade', effects: [] },
      [NEXT_REMAINING]: { id: NEXT_REMAINING, type: 'upgrade', effects: [] },
      AWAIT_SOCKET_TX_DECK_CARD: { id: 'AWAIT_SOCKET_TX_DECK_CARD', type: 'basic_unicorn', effects: [] },
    },
    turn: { currentPlayerId: ACTOR, phase: 'action', has_drawn: true },
    deck: ['AWAIT_SOCKET_TX_DECK_CARD'],
    discard: [],
    nursery: [],
  };

  const created = await request(app).post('/api/game/test/create').send({ state });
  expect(created.status).toBe(200);
  const gameId = created.body.id as string;
  const opened = await request(app)
    .post(`/api/game/${gameId}/play`)
    .send({ cardId: SOURCE });

  expect(opened.status).toBe(200);
  expect(opened.body.pending).toMatchObject({ kind: 'await_choice', chooserId: CHOOSER });
  expect(opened.body.pending.options).toEqual(expect.arrayContaining([SELECTED, REMAINING]));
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

test('socket await_choice resolution rolls back after the selected card is actually discarded', async () => {
  const gameId = await openEffectGeneratedAwaitChoice();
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
  let mutationObserved = false;
  jest.spyOn(executor, 'maybeInterceptMagicToHand').mockImplementation((ctx, chooser, cardId) => {
    original(ctx, chooser, cardId);
    mutationObserved = cardId === SELECTED
      && !chooser.hand.includes(SELECTED)
      && chooser.discard.includes(SELECTED);
    if (mutationObserved) throw new Error('injected socket failure after await_choice card mutation');
  });
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

  const ack = await socket.trigger('resolve_pending', { gameId, playerId: CHOOSER, cardId: SELECTED });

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

test('socket multi-step force_discard rolls back after discarding the first choice and opening the next window', async () => {
  const gameId = await openEffectGeneratedAwaitChoice(2, true);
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
  let observedAfterFirstDiscard: any;
  jest.spyOn(executor, 'maybeInterceptMagicToHand').mockImplementation((ctx, chooser, cardId) => {
    original(ctx, chooser, cardId);
    if (cardId === SELECTED && chooser.discard.includes(SELECTED)) {
      observedAfterFirstDiscard = {
        hand: [...chooser.hand],
        discard: [...chooser.discard],
        pending: structuredClone(ctx.entry?.pending),
      };
      throw new Error('injected socket failure after first force_discard mutation');
    }
  });
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

  const ack = await socket.trigger('resolve_pending', { gameId, playerId: CHOOSER, cardId: SELECTED });

  expect(observedAfterFirstDiscard).toMatchObject({
    hand: [REMAINING],
    discard: [SELECTED],
    pending: {
      kind: 'await_choice',
      chooserId: NEXT_CHOOSER,
      remaining: 1,
      done: [CHOOSER],
    },
  });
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

test('socket multi-step force_discard commits and acknowledges the next chooser window', async () => {
  const gameId = await openEffectGeneratedAwaitChoice(2, true);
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
  let observedAfterFirstDiscard: any;
  jest.spyOn(executor, 'maybeInterceptMagicToHand').mockImplementation((ctx, chooser, cardId) => {
    original(ctx, chooser, cardId);
    if (cardId === SELECTED && chooser.discard.includes(SELECTED)) {
      observedAfterFirstDiscard = {
        hand: [...chooser.hand],
        discard: [...chooser.discard],
        pending: structuredClone(ctx.entry?.pending),
      };
    }
  });

  const ack = await socket.trigger('resolve_pending', { gameId, playerId: CHOOSER, cardId: SELECTED });

  expect(observedAfterFirstDiscard).toMatchObject({
    hand: [REMAINING],
    discard: [SELECTED],
    pending: {
      kind: 'await_choice',
      chooserId: NEXT_CHOOSER,
      options: [NEXT_SELECTED, NEXT_REMAINING],
      remaining: 1,
      done: [CHOOSER],
    },
  });
  expect(ack).toMatchObject({ ok: true, pending: {
    kind: 'await_choice',
    chooserId: NEXT_CHOOSER,
    options: [NEXT_SELECTED, NEXT_REMAINING],
    remaining: 1,
    done: [CHOOSER],
  } });

  const committed = games.get(gameId)!;
  expect(committed).not.toBe(live);
  expect(ack.state).toEqual(committed.state);
  expect(ack.pending).toEqual(committed.pending);
  expect(ack.logs).toEqual(committed.logs.slice(-100));
  expect(committed.state.players.find(player => player.id === CHOOSER)!.discard).toEqual([SELECTED]);
  expect(committed.state.players.find(player => player.id === NEXT_CHOOSER)!.hand).toEqual([NEXT_SELECTED, NEXT_REMAINING]);
  expect(committed.pending).toMatchObject({
    kind: 'await_choice',
    chooserId: NEXT_CHOOSER,
    options: [NEXT_SELECTED, NEXT_REMAINING],
    remaining: 1,
    done: [CHOOSER],
  });
  expect(committed.revision).toBe((before.revision ?? 0) + 1);
  expect(committed.pendingTimeout).toBeDefined();
  expect(committed.pendingTimeout).not.toBe(before.pendingTimeout);
  expect(committed.logs).toEqual(expect.arrayContaining([
    expect.objectContaining({ details: expect.objectContaining({ chosenByPlayer: true }) }),
  ]));

  expect(io.broadcasts.map(({ event }) => event)).toEqual(['state_update', 'pending_update', 'logs_update']);
  expect(io.broadcasts.every(({ room }) => room === `game:${gameId}`)).toBe(true);
  expect(io.broadcasts.every(({ revision, committedEntry, pending }) =>
    revision === committed.revision && committedEntry && JSON.stringify(pending) === JSON.stringify(committed.pending))).toBe(true);
  expect(io.broadcasts[0].payload).toEqual(committed.state);
  expect(io.broadcasts[1].payload).toEqual(committed.pending);
  expect(io.broadcasts[2].payload).toEqual(committed.logs.slice(-100));
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(live.pendingTimeout).toBe(before.pendingTimeout);
});

test('socket await_choice resolution commits the discard and publishes only the committed entry', async () => {
  const gameId = await openEffectGeneratedAwaitChoice();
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
  let mutationSnapshot: any;
  jest.spyOn(executor, 'maybeInterceptMagicToHand').mockImplementation((ctx, chooser, cardId) => {
    original(ctx, chooser, cardId);
    if (cardId === SELECTED) {
      mutationSnapshot = {
        chooserHand: [...chooser.hand],
        chooserDiscard: [...chooser.discard],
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

  const ack = await socket.trigger('resolve_pending', { gameId, playerId: CHOOSER, cardId: SELECTED });

  expect(mutationSnapshot).toMatchObject({
    chooserHand: [REMAINING],
    chooserDiscard: [SELECTED],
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
  const chooser = committed.state.players.find(player => player.id === CHOOSER)!;
  expect(chooser.hand).toEqual([REMAINING]);
  expect(chooser.discard).toEqual([SELECTED]);
  expect(committed.pending).toBeNull();
  expect(committed.revision).toBe((before.revision ?? 0) + 1);
  expect(committed.logs).toEqual(expect.arrayContaining([
    expect.objectContaining({ details: expect.objectContaining({ chosenByPlayer: true }) }),
  ]));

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
