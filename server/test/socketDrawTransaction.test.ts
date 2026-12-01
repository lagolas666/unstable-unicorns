import { EventBus } from '../src/engine/events';
import * as gameService from '../src/gameService';
import { GameEntry, games } from '../src/gameStore';
import { registerSocketHandlers } from '../src/socket/handlers';
import { gameState, player } from './helpers/state';

type Broadcast = { event: string; payload: any; committed: boolean; revision: number | undefined };

class FakeIo {
  private connectionHandler: ((socket: FakeSocket) => void) | null = null;
  broadcasts: Broadcast[] = [];

  on(event: string, handler: (socket: FakeSocket) => void) {
    if (event === 'connection') this.connectionHandler = handler;
    return this;
  }

  to(room: string) {
    return {
      emit: (event: string, payload: any) => {
        const gameId = room.slice('game:'.length);
        const live = games.get(gameId);
        this.broadcasts.push({
          event,
          payload: structuredClone(payload),
          committed: !!live && live !== entriesById.get(gameId),
          revision: live?.revision,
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
  private handlers = new Map<string, (...args: any[]) => void>();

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

const entriesById = new Map<string, GameEntry>();
const io = new FakeIo();
registerSocketHandlers(io as any);
const socket = io.connect(new FakeSocket());

function makeEntry(): GameEntry {
  return {
    state: gameState({
      players: [
        player({ id: 'active', hand: ['existing'] }),
        player({ id: 'other', hand: ['other-card'] }),
      ],
      cards: {
        existing: { id: 'existing', name: 'Existing', type: 'basic_unicorn', effects: [] },
        'other-card': { id: 'other-card', name: 'Other', type: 'basic_unicorn', effects: [] },
        drawn: { id: 'drawn', name: 'Drawn', type: 'basic_unicorn', effects: [] },
      },
      turn: { currentPlayerId: 'active', phase: 'begin_turn', has_drawn: false },
      deck: ['drawn'],
      discard: [],
    }),
    bus: new EventBus(),
    logs: [{ t: 1, type: 'debug', details: { marker: 'before' } }],
    pending: null,
    revision: 12,
  };
}

function installEntry(gameId: string, entry: GameEntry): void {
  entriesById.set(gameId, entry);
  games.set(gameId, entry);
}

function committedBroadcasts(gameId: string) {
  return io.broadcasts.map(({ event, committed, revision }) => ({ event, committed, revision }));
}

beforeEach(() => {
  for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
  games.clear();
  entriesById.clear();
  io.broadcasts = [];
});

afterEach(() => {
  for (const entry of games.values()) if (entry.pendingTimeout) clearTimeout(entry.pendingTimeout);
  games.clear();
  entriesById.clear();
  jest.restoreAllMocks();
});

test('socket draw_card commits draw before ordered state and log broadcasts', async () => {
  const gameId = 'socket-draw-commit';
  const live = makeEntry();
  installEntry(gameId, live);

  const ack = await socket.trigger('draw_card', { gameId, playerId: 'active' });

  const committed = games.get(gameId)!;
  expect(ack).toMatchObject({ ok: true, state: committed.state, logs: committed.logs });
  expect(committed).not.toBe(live);
  expect(committed.revision).toBe(13);
  expect(committed.state.players[0].hand).toEqual(['existing', 'drawn']);
  expect(committed.state.deck).toEqual([]);
  expect(committed.state.turn).toMatchObject({ phase: 'action', has_drawn: true });
  expect(committed.logs.at(-1)).toMatchObject({ type: 'draw', playerId: 'active', details: { mode: 'official', qty: 1, via: 'socket' } });
  expect(committedBroadcasts(gameId)).toEqual([
    { event: 'state_update', committed: true, revision: 13 },
    { event: 'logs_update', committed: true, revision: 13 },
  ]);
  expect(io.broadcasts[0].payload).toEqual(committed.state);
  expect(io.broadcasts[1].payload).toEqual(committed.logs);
  expect(live.state.players[0].hand).toEqual(['existing']);
  expect(live.state.deck).toEqual(['drawn']);
  expect(live.revision).toBe(12);
});

test('socket draw_card rolls back after a real working-copy draw mutation fails', async () => {
  const gameId = 'socket-draw-rollback';
  const live = makeEntry();
  live.pendingTimeout = setTimeout(() => undefined, 60_000);
  installEntry(gameId, live);
  const before = {
    state: structuredClone(live.state),
    pending: structuredClone(live.pending),
    logs: structuredClone(live.logs),
    revision: live.revision,
    timer: live.pendingTimeout,
  };
  const originalDrawCard = gameService.drawCard;
  let mutationObserved = false;
  jest.spyOn(gameService, 'drawCard').mockImplementation(async (...args) => {
    const result = await originalDrawCard(...args);
    const workingEntry = args[3]?.entry;
    mutationObserved = workingEntry?.state.players[0].hand.includes('drawn') === true
      && workingEntry.state.deck?.length === 0
      && workingEntry.logs.some(log => log.type === 'draw');
    if (mutationObserved) throw new Error('injected failure after socket draw mutation');
    return result;
  });

  const ack = await socket.trigger('draw_card', { gameId, playerId: 'active' });

  expect(mutationObserved).toBe(true);
  expect(ack).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
  expect(games.get(gameId)).toBe(live);
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(live.pendingTimeout).toBe(before.timer);
  expect(io.broadcasts).toEqual([]);
});

test.each([
  ['wrong actor', 'other', 'begin_turn', 'NOT_YOUR_TURN'],
  ['wrong phase', 'active', 'action', 'WRONG_PHASE'],
] as const)('socket draw_card refuses %s without live changes or publication', async (_label, playerId, phase, expectedCode) => {
  const gameId = `socket-draw-refusal-${_label.replace(' ', '-')}`;
  const live = makeEntry();
  live.state.turn.phase = phase;
  installEntry(gameId, live);
  const before = {
    state: structuredClone(live.state),
    pending: structuredClone(live.pending),
    logs: structuredClone(live.logs),
    revision: live.revision,
  };

  const ack = await socket.trigger('draw_card', { gameId, playerId });

  expect(ack).toMatchObject({ ok: false, code: expectedCode });
  expect(games.get(gameId)).toBe(live);
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(io.broadcasts).toEqual([]);
});
