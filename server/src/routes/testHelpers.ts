import { Router } from 'express';
import { EventBus } from '../engine/events';
import { GameState } from '../engine/state';
import { games } from '../gameStore';
import { schedulePendingResolution } from '../gameService';
import { createGameFlow } from '../engine/gameFlow';

const router = Router();

function makeId() {
  return Math.random().toString(36).slice(2, 10);
}

  // POST /api/game/test/create { id?: string, state?: Partial<GameState> }
  router.post('/test/create', (req, res) => {
    const id = String(req.body?.id || makeId());
    const baseState: GameState = {
      players: [],
      turn: { currentPlayerId: '', phase: 'action', has_drawn: false },
      cards: {},
      deck: [],
      discard: [],
    } as any;
    const payload = (req.body?.state || {}) as Partial<GameState>;
    const merged: GameState = {
      ...baseState,
      ...payload,
      turn: { ...baseState.turn, ...(payload.turn || {}) },
    } as any;
    if (merged.ruleset === 'playtest_mvp' && !merged.flow) {
      merged.flow = createGameFlow('active_turn', merged.turn.currentPlayerId || null);
    }
    if (!merged.discard) (merged as any).discard = [];
    if (!merged.deck) (merged as any).deck = [];
    const entry = { state: merged, bus: new EventBus(), logs: [], pending: null as any };
    games.set(id, entry);
    return res.json({ id, state: merged });
  });

  // GET /api/game/test/state/:id -> { state, pending, logs }
  router.get('/test/state/:id', (req, res) => {
    const entry = games.get(req.params.id);
    if (!entry) return res.status(404).json({ code: 'game_not_found',  message: 'Game not found' });
    return res.json({ state: entry.state, pending: entry.pending, logs: entry.logs });
  });

  // POST /api/game/test/set/:id { state: Partial<GameState> }
  router.post('/test/set/:id', (req, res) => {
    const entry = games.get(req.params.id);
    if (!entry) return res.status(404).json({ code: 'game_not_found',  message: 'Game not found' });
    const payload = (req.body?.state || {}) as Partial<GameState> & { pending?: any };
    entry.state = { ...entry.state, ...payload, turn: { ...entry.state.turn, ...(payload.turn || {}) } } as any;
    if (Object.prototype.hasOwnProperty.call(payload, 'pending')) {
      (entry as any).pending = (payload as any).pending || null;
      // если передан expiresAt — обновим таймер
      const exp = Number((entry as any).pending?.expiresAt || 0);
      if (exp > 0) {
        const remaining = Math.max(0, exp - Date.now());
        schedulePendingResolution(req.params.id, Math.max(500, remaining));
      }
    }
    return res.json({ state: entry.state });
  });

export default router;
