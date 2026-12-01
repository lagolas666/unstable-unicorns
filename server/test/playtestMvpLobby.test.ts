import request from 'supertest';
import app from '../src/testApp';
import LobbyStore from '../src/lobbyStore';

let sequence = 0;
function roomName(label: string): string {
  sequence += 1;
  return `playtest-mvp-${label}-${Date.now()}-${sequence}`;
}

async function createRoom(label: string, maxPlayers?: unknown) {
  const name = roomName(label);
  const body: Record<string, unknown> = { name, playerId: `owner-${name}` };
  if (maxPlayers !== undefined) body.maxPlayers = maxPlayers;
  return request(app).post('/api/lobby/create').send(body);
}

describe('Playtest MVP room capacity and player boundaries', () => {
  it('defaults to the rules maximum of eight and accepts a seven-player room', async () => {
    const created = await createRoom('seven');
    expect(created.status).toBe(201);
    expect(created.body.maxPlayers).toBe(8);
    expect(created.body.ownerId).toBe(created.body.players[0]);

    let room = created.body;
    for (let i = 1; i <= 6; i += 1) {
      const joined = await request(app)
        .post('/api/lobby/join')
        .send({ roomId: room.id, playerId: `mvp-seven-${sequence}-${i}` });
      expect(joined.status).toBe(200);
      room = joined.body;
    }
    expect(room.players).toHaveLength(7);
    expect(room.status).toBe('waiting');
  });

  it.each([0, 1, 9, 2.5, 'not-a-number'])('rejects invalid room capacity %p', async (capacity) => {
    const created = await createRoom('invalid', capacity);
    expect(created.status).toBe(400);
    expect(created.body.code).toBe('invalid_room_capacity');
  });

  it('enforces capacity, keeps repeated joins idempotent, and starts only for the owner with a consistent shuffled roster', async () => {
    const created = await createRoom('full', 8);
    expect(created.status).toBe(201);
    let room = created.body;

    for (let i = 1; i <= 7; i += 1) {
      const joined = await request(app)
        .post('/api/lobby/join')
        .send({ roomId: room.id, playerId: `mvp-full-${sequence}-${i}` });
      expect(joined.status).toBe(200);
      room = joined.body;
    }

    const duplicatePlayerId = `mvp-full-${sequence}-1`;
    const duplicate = await request(app)
      .post('/api/lobby/join')
      .send({ roomId: room.id, playerId: duplicatePlayerId });
    expect(duplicate.status).toBe(200);
    expect(duplicate.body.players).toHaveLength(8);

    const ninth = await request(app)
      .post('/api/lobby/join')
      .send({ roomId: room.id, playerId: `mvp-full-${sequence}-9` });
    expect(ninth.status).toBe(409);
    expect(ninth.body.code).toBe('room_full');
    expect(LobbyStore.getRoom(room.id)?.players).toHaveLength(8);

    const originalRoster = [...room.players];
    const guestId = originalRoster.find((playerId: string) => playerId !== room.ownerId);
    const deniedStart = await request(app)
      .post('/api/lobby/start')
      .send({ roomId: room.id, playerId: guestId });
    expect(deniedStart.status).toBe(403);
    expect(deniedStart.body.code).toBe('owner_required');
    expect(LobbyStore.getRoom(room.id)?.status).toBe('waiting');

    const started = await request(app)
      .post('/api/lobby/start')
      .send({ roomId: room.id, playerId: room.ownerId });
    expect(started.status).toBe(200);
    expect(started.body.status).toBe('in_progress');
    expect(started.body.players).toHaveLength(originalRoster.length);
    expect([...started.body.players].sort()).toEqual([...originalRoster].sort());
    expect(started.body.state.players.map((player: { id: string }) => player.id)).toEqual(started.body.players);
    expect(started.body.state.turn.currentPlayerId).toBe(started.body.players[0]);
    expect(started.body.state.flow.activePlayerId).toBe(started.body.state.turn.currentPlayerId);

    const joinAfterStart = await request(app)
      .post('/api/lobby/join')
      .send({ roomId: room.id, playerId: `mvp-full-${sequence}-late` });
    expect(joinAfterStart.status).toBe(409);
    expect(joinAfterStart.body.code).toBe('room_already_started');

    const startAgain = await request(app)
      .post('/api/lobby/start')
      .send({ roomId: room.id, playerId: room.ownerId });
    expect(startAgain.status).toBe(409);
    expect(startAgain.body.code).toBe('room_already_started');
  });

  it('refuses to start with fewer than two players and identifies unknown rooms', async () => {
    const created = await createRoom('too-small', 2);
    expect(created.status).toBe(201);

    const started = await request(app)
      .post('/api/lobby/start')
      .send({ roomId: created.body.id, playerId: created.body.ownerId });
    expect(started.status).toBe(400);
    expect(started.body.code).toBe('invalid_player_count');
    expect(LobbyStore.getRoom(created.body.id)?.status).toBe('waiting');

    const unknown = await request(app)
      .post('/api/lobby/join')
      .send({ roomId: `missing-${Date.now()}`, playerId: 'mvp-player' });
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('room_not_found');
  });

  it('creates one game state for seven players, and rejects a ninth player before creating state', async () => {
    const sevenIds = Array.from({ length: 7 }, (_, i) => `mvp-game-seven-${Date.now()}-${i}`);
    const sevenPlayerGame = await request(app).post('/api/game').send({ players: sevenIds.map((id) => ({ id })) });
    expect(sevenPlayerGame.status).toBe(201);
    expect(sevenPlayerGame.body.state.players.map((player: { id: string }) => player.id)).toEqual(sevenIds);

    const overflow = await request(app)
      .post('/api/game')
      .send({ players: Array.from({ length: 9 }, (_, i) => ({ id: `mvp-overflow-${Date.now()}-${i}` })) });
    expect(overflow.status).toBe(400);
    expect(overflow.body.code).toBe('too_many_players');
  });

  it('publishes the same existing game id in the started room for every lobby client', async () => {
    const roomResponse = await createRoom('shared-game', 2);
    let room = roomResponse.body;
    const guestId = `shared-${sequence}-guest`;
    const joined = await request(app).post('/api/lobby/join').send({ roomId: room.id, playerId: guestId });
    expect(joined.status).toBe(200);
    room = joined.body;

    const gameResponse = await request(app).post('/api/game').send({
      ruleset: 'playtest_mvp',
      players: room.players.map((id: string) => ({ id })),
    });
    expect(gameResponse.status).toBe(201);

    const deniedStart = await request(app)
      .post('/api/lobby/start')
      .send({ roomId: room.id, playerId: guestId, gameId: gameResponse.body.id });
    expect(deniedStart.status).toBe(403);
    expect(deniedStart.body.code).toBe('owner_required');

    const started = await request(app)
      .post('/api/lobby/start')
      .send({ roomId: room.id, playerId: room.ownerId, gameId: gameResponse.body.id });
    expect(started.status).toBe(200);
    expect(started.body.gameId).toBe(gameResponse.body.id);
    expect([...started.body.players].sort()).toEqual([...room.players].sort());
    expect(started.body.state.players.map((player: { id: string }) => player.id)).toEqual(started.body.players);
    expect(started.body.state.turn.currentPlayerId).toBe(started.body.players[0]);
    expect((await request(app).get('/api/lobby/rooms')).body.find((candidate: { id: string }) => candidate.id === room.id).gameId)
      .toBe(gameResponse.body.id);
  });
});
