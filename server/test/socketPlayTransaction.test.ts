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

function makeEntry(card: any, phase = 'action'): GameEntry {
  const handCard = card.id;
  return {
    state: gameState({
      players: [
        player({ id: 'active', hand: [handCard] }),
        player({ id: 'other', hand: ['other-card'], stable: ['victim'] }),
      ],
      cards: {
        [handCard]: card,
        'other-card': { id: 'other-card', name: 'Other', type: 'basic_unicorn', effects: [] },
        victim: { id: 'victim', name: 'Victim', type: 'basic_unicorn', effects: [] },
      },
      turn: { currentPlayerId: 'active', phase, has_drawn: true },
      deck: [],
      discard: [],
    }),
    bus: new EventBus(),
    logs: [{ t: 1, type: 'debug', details: { marker: 'before' } }],
    pending: null,
    revision: 21,
  };
}

function installEntry(gameId: string, entry: GameEntry): void {
  entriesById.set(gameId, entry);
  games.set(gameId, entry);
}

function committedBroadcasts() {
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

test('socket play_card commits pending window before ordered broadcasts and ACK', async () => {
  const gameId = 'socket-play-pending-commit';
  const live = makeEntry({
    id: 'effect-card', name: 'Effect', type: 'basic_unicorn',
    effects: [{ trigger: 'on_play', actions: [{ kind: 'destroy', targets: { scope: 'opponent', zone: 'stable' } }] }],
  });
  installEntry(gameId, live);

  const ack = await socket.trigger('play_card', {
    gameId, playerId: 'active', cardId: 'effect-card', targets: ['victim'], targetPlayerId: 'other',
  });

  const committed = games.get(gameId)!;
  expect(ack).toMatchObject({ ok: true, state: committed.state, pending: committed.pending, logs: committed.logs });
  expect(committed).not.toBe(live);
  expect(committed.revision).toBe(22);
  expect(committed.pending).toMatchObject({ kind: 'play', actorId: 'active', cardId: 'effect-card', prefill: { targets: ['victim'], playerId: 'other' }, revision: 22 });
  expect(committed.logs.at(-1)).toMatchObject({ type: 'play', playerId: 'active', details: { pending: 'play', cardId: 'effect-card', via: 'autoWindow' } });
  expect(committedBroadcasts()).toEqual([
    { event: 'pending_update', committed: true, revision: 22 },
    { event: 'logs_update', committed: true, revision: 22 },
  ]);
  expect(io.broadcasts[0].payload).toEqual(committed.pending);
  expect(io.broadcasts[1].payload).toEqual(committed.logs.slice(-100));
  expect(live.pending).toBeNull();
  expect(live.logs).toHaveLength(1);
  expect(live.revision).toBe(21);
});

test('socket play_card rolls back a real working-copy play mutation on exception', async () => {
  const gameId = 'socket-play-rollback';
  const live = makeEntry({ id: 'basic', name: 'Basic', type: 'basic_unicorn', effects: [] });
  live.pendingTimeout = setTimeout(() => undefined, 60_000);
  installEntry(gameId, live);
  const before = {
    state: structuredClone(live.state), pending: structuredClone(live.pending),
    logs: structuredClone(live.logs), revision: live.revision, timer: live.pendingTimeout,
  };
  const originalPlayCard = gameService.playCard;
  let mutationObserved = false;
  jest.spyOn(gameService, 'playCard').mockImplementation(async (...args) => {
    const result = await originalPlayCard(...args);
    const workingEntry = args[4]?.entry;
    mutationObserved = workingEntry?.state.players[0].hand.length === 0
      && workingEntry.state.players[0].stable.includes('basic')
      && workingEntry.logs.some(log => log.type === 'play');
    if (mutationObserved) throw new Error('injected failure after socket play mutation');
    return result;
  });

  const ack = await socket.trigger('play_card', { gameId, playerId: 'active', cardId: 'basic' });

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
  ['wrong actor', 'other', 'action', 'NOT_YOUR_TURN'],
  ['wrong phase', 'active', 'begin_turn', 'WRONG_PHASE'],
] as const)('socket play_card refuses %s without commit or publication', async (_label, playerId, phase, expectedCode) => {
  const gameId = `socket-play-refusal-${_label.replace(' ', '-')}`;
  const live = makeEntry({ id: 'basic', name: 'Basic', type: 'basic_unicorn', effects: [] }, phase);
  installEntry(gameId, live);
  const before = {
    state: structuredClone(live.state), pending: structuredClone(live.pending),
    logs: structuredClone(live.logs), revision: live.revision,
  };

  const ack = await socket.trigger('play_card', { gameId, playerId, cardId: 'basic' });

  expect(ack).toMatchObject({ ok: false, code: expectedCode });
  expect(games.get(gameId)).toBe(live);
  expect(live.state).toEqual(before.state);
  expect(live.pending).toEqual(before.pending);
  expect(live.logs).toEqual(before.logs);
  expect(live.revision).toBe(before.revision);
  expect(io.broadcasts).toEqual([]);
});
