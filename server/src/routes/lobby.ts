import { Router } from 'express';
import LobbyStore from '../lobbyStore';
import { MIN_PLAYERS, MAX_PLAYERS } from '../game/config';
import { createGameFlow, isPlaytestMvpState, transitionGameFlow } from '../engine/gameFlow';
import { games } from '../gameStore';
import { EventBus } from '../engine/events';

const router = Router();

// List all lobby rooms
router.get('/rooms', (req, res) => {
  res.json(LobbyStore.getRooms());
});

// Create a new lobby room
router.post('/create', (req, res) => {
  const { name, maxPlayers, playerId } = req.body || {};
  if (!name) {
    return res.status(400).json({ code: 'name_required', error: 'name is required' });
  }
  if (typeof playerId !== 'string' || !playerId.trim()) {
    return res.status(400).json({ code: 'player_id_required', error: 'playerId is required' });
  }
  const capacity = maxPlayers === undefined ? MAX_PLAYERS : Number(maxPlayers);
  if (!Number.isInteger(capacity) || capacity < MIN_PLAYERS || capacity > MAX_PLAYERS) {
    return res.status(400).json({
      code: 'invalid_room_capacity',
      error: `maxPlayers must be an integer between ${MIN_PLAYERS} and ${MAX_PLAYERS}`,
    });
  }
  const room = LobbyStore.createRoom(String(name), capacity, playerId.trim());
  return res.status(201).json(room);
});

// Join a room
router.post('/join', (req, res) => {
  const { roomId, playerId } = req.body || {};
  if (!roomId || !playerId) return res.status(400).json({ code: 'join_fields_required', error: 'roomId and playerId required' });
  const existing = LobbyStore.getRoom(String(roomId));
  if (!existing) return res.status(404).json({ code: 'room_not_found', error: 'Room not found' });
  if (existing.status !== 'waiting') return res.status(409).json({ code: 'room_already_started', error: 'Room already started' });
  const room = LobbyStore.joinRoom(String(roomId), String(playerId));
  if (!room) return res.status(409).json({ code: 'room_full', error: 'Room is full' });
  return res.json(room);
});

// Leave a room
router.post('/leave', (req, res) => {
  const { roomId, playerId } = req.body || {};
  if (!roomId || !playerId) return res.status(400).json({ error: 'roomId and playerId required' });
  const room = LobbyStore.leaveRoom(String(roomId), String(playerId));
  if (!room) return res.status(400).json({ error: 'Unable to leave room' });
  res.json(room);
});

// Start a game in the lobby
router.post('/start', (req, res) => {
  const { roomId, playerId: starterId, gameId: requestedGameId } = req.body || {};
  if (!roomId) return res.status(400).json({ code: 'room_id_required', error: 'roomId required' });
  if (typeof starterId !== 'string' || !starterId.trim()) {
    return res.status(400).json({ code: 'player_id_required', error: 'playerId is required' });
  }
  const current = LobbyStore.getRoom(String(roomId));
  if (!current) return res.status(404).json({ code: 'room_not_found', error: 'Room not found' });
  if (current.status !== 'waiting') return res.status(409).json({ code: 'room_already_started', error: 'Room already started' });
  if (current.ownerId !== starterId.trim()) {
    return res.status(403).json({ code: 'owner_required', error: 'Only the room owner can start the game' });
  }
  if (current.players.length < MIN_PLAYERS || current.players.length > current.maxPlayers) {
    return res.status(400).json({
      code: 'invalid_player_count',
      error: `A game requires between ${MIN_PLAYERS} and ${current.maxPlayers} players`,
    });
  }
  const shuffledPlayerIds = [...current.players];
  for (let i = shuffledPlayerIds.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffledPlayerIds[i], shuffledPlayerIds[j]] = [shuffledPlayerIds[j], shuffledPlayerIds[i]];
  }

  let gameId: string;
  let state: any;
  if (requestedGameId) {
    const gameEntry = games.get(String(requestedGameId));
    if (!gameEntry) return res.status(404).json({ code: 'game_not_found', error: 'Game not found' });
    if (!isPlaytestMvpState(gameEntry.state)) return res.status(400).json({ code: 'invalid_game_ruleset', error: 'Room requires a playtest MVP game' });
    const gamePlayerIds = gameEntry.state.players.map((player) => player.id);
    const uniqueGamePlayerIds = new Set(gamePlayerIds);
    if (uniqueGamePlayerIds.size !== current.players.length || current.players.some((playerId) => !uniqueGamePlayerIds.has(playerId))) {
      return res.status(400).json({ code: 'game_players_mismatch', error: 'Game players must match the room roster' });
    }
    gameId = String(requestedGameId);
    state = gameEntry.state;
    const playersById = new Map(state.players.map((player: { id: string }) => [player.id, player]));
    state.players = shuffledPlayerIds.map((playerId) => playersById.get(playerId));
    state.turn.currentPlayerId = state.players[0].id;
    if (state.flow) state.flow.activePlayerId = state.turn.currentPlayerId;
  } else {
    // Legacy room-start clients may not send a gameId. Create the one shared MVP game here.
    const cards: Record<string, any> = {};
    const deck: string[] = [];
    const nursery: string[] = [];
    for (let i = 0; i < current.players.length; i += 1) {
      const babyId = `mvp_baby_${Date.now()}_${i}`;
      cards[babyId] = { id: babyId, name: 'Baby Unicorn', type: 'baby_unicorn', source_zone: 'nursery_only', effects: [] };
      nursery.push(babyId);
    }
    for (let i = 0; i < 60; i += 1) {
      const cardId = `mvp_basic_${Date.now()}_${i}`;
      cards[cardId] = { id: cardId, name: 'Basic Unicorn', type: 'basic_unicorn', effects: [] };
      deck.push(cardId);
    }
    for (let i = deck.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    const players = shuffledPlayerIds.map((id) => ({ id, deck: [], hand: [], discard: [], stable: [], nursery: [], field: [], action_points: 1 }));
    state = {
      players,
      turn: { currentPlayerId: players[0].id, phase: 'begin_turn', has_drawn: false },
      cards,
      deck,
      discard: [],
      nursery,
      ruleset: 'playtest_mvp',
      flow: createGameFlow('waiting_players', null),
    };
    state.players.forEach((player: any) => player.stable.push(state.nursery.pop()));
    for (const player of state.players) for (let i = 0; i < 5; i += 1) player.hand.push(state.deck.pop());
    transitionGameFlow(state, 'players_ready');
    gameId = Math.random().toString(36).slice(2, 10);
    games.set(gameId, { state, bus: new EventBus(), logs: [], pending: null });
  }
  const room = LobbyStore.startRoom(String(roomId), gameId, shuffledPlayerIds);
  if (!room) return res.status(404).json({ code: 'room_not_found', error: 'Room not found' });
  return res.json({ ...room, gameId, state });
});

export default router;
