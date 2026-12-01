import { Router, Request, Response } from 'express';
import mongoose from 'mongoose';
import { EventBus } from '../engine/events';
import { GameState, PlayerState } from '../engine/state';
import { resolveEffect, ResolveContext, resolveActions, triggerTurnStartEffects, TurnStartPrompt, dispatchTrigger } from '../engine/executor';
import { Card, Effect, Trigger } from '../../../shared/src/types';
import CardModel from '../models/Card';
import { applyCanReactFlagsToDict } from '../data/canReactFlags';
import { loadCatalogFixture } from '../data/catalog';
import { isNurseryOnly, isUnicornCard, cardMatchesGroup } from '../engine/unicornTypes';
import { runGameTransaction } from '../engine/gameTransaction';
import { createGameFlow, isPlaytestMvpBasicCard, isPlaytestMvpNurseryCard, isPlaytestMvpState } from '../engine/gameFlow';
import { MAX_PLAYERS } from '../game/config';

// In-memory game storage for prototype
type LogEntry = { t: number; type: 'draw' | 'play' | 'end' | 'react' | 'discard' | 'turn_start_effect' | 'trigger_effect' | 'debug'; playerId?: string; details?: any };
// Задача 6b: типы pending-состояния и объект games вынесены в ../gameStore
import { games, Pending, PendingPlay, PendingPrompt, PendingTurnStartEffect, PendingTriggerEffect, PendingPlayCore } from '../gameStore';
import { playCard, endTurn, drawCard, schedulePendingResolution, ctxFor, performPlayNow, matchesCardGroup, currentHandLimit, checkWin, countUnicornsForWin, isUnicorn, hasDangerousEffect, hasUnicornOnPlayEffect, swapChoiceRequirement, maybeEndOnDeckEmpty, HAND_LIMIT_BASE, WIN_UNICORNS_BASE , reactRedirect, reactInterceptSteal, reactIntercept, reactPrevent, reactIgnoreTarget, reactNeigh, reactCounterNeigh, reactHypnorog, reactRewind, reactSuperNeigh, reactFrankencornIntercept, reactPlayAsInstant, reactShield, reactObjection, resolvePendingNow } from '../gameService';


function makeId() {
  return Math.random().toString(36).slice(2, 10);
}

// Helper: detect if any player controls a card that blocks others from playing Neigh-like instants
function findNeighBlockOwner(state: GameState): string | null {
  for (const p of state.players) {
    for (const cid of p.stable) {
      const c = (state.cards as any)[cid] as any;
      if (!c) continue;
      // Общий флаг карты, без зависимости от её названия.
      if (c.blocks_neigh_for_others === true || c.static_properties?.blocks_neigh_for_others === true) return p.id;
    }
  }
  return null;
}



// Helper: schedule auto-resolution of a pending play after a timeout; resets existing timer


const router = Router();

// D1b: после победы партия окончена — мутирующие входы отдают 409 без единой мутации.
// Проверка одна на весь роутер: иначе каждый новый маршрут снова открывал бы мёртвую партию.
// Пропускаем: чтение (GET/HEAD), создание партии (POST /) и служебные /test/* —
// они готовят фикстуру, в том числе выставляют winnerId.
function gameOverGate(req: Request, res: Response, next: any) {
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next();
  // req.path в router.use относительный: '/<id>/play' -> id = 'gameid'
  const rel = String(req.path || '/' );
  if (rel === '/' || rel === '' || rel.startsWith('/test')) return next();
  const gameId = rel.split('/').filter(Boolean)[0] || '';
  const entry = gameId ? games.get(gameId) : undefined;
  const winnerId = entry && (entry.state as any).winnerId;
  if (winnerId) return res.status(409).json({ code: 'game_is_over',  message: 'Game is over', gameOver: true, winnerId });
  return next();
}
router.use(gameOverGate);

// Playtest MVP intentionally has no instant-reaction actions.
router.use('/:id/react', (req, res, next) => {
  const entry = games.get(String(req.params.id));
  if (entry && isPlaytestMvpState(entry.state)) {
    return res.status(400).json({ code: 'action_not_available_in_playtest_mvp', message: 'Reactions are not available in playtest MVP' });
  }
  return next();
});

// Config defaults (can be moved to state/config later)


// POST /api/game
// body: { players: [{ id: string, deckCardIds?: string[] }]} -> initialize game with shuffled decks
router.post('/', async (req, res) => {
  try {
    const { players } = req.body as { players: { id: string; deckCardIds?: string[]; seedTop?: string[] }[] };
    if (!players || players.length < 2) return res.status(400).json({ code: 'need_at_least_2_players',  message: 'Need at least 2 players' });
    if (players.length > MAX_PLAYERS) return res.status(400).json({ code: 'too_many_players', message: `A game supports at most ${MAX_PLAYERS} players` });

    // Load all cards dictionary (optional DB)
    let cards: Card[] = [] as any;
    try {
      // DEF-06: без активного соединения mongoose буферизует запрос и висит bufferTimeoutMS (10 с).
      // Если соединения нет — сразу используем встроенный seed ниже, ответ остаётся прежним.
      if (mongoose.connection.readyState === 1) {
        cards = await CardModel.find().lean<Card[]>();
      }
    } catch (_) {
      // no DB available; continue with seed
      cards = [] as any;
    }

    const dict: Record<string, Card> = {} as any;
    for (const c of cards) dict[(c as any)._id || (c as any).id || (c as any).id] = c as any;

    // Without Mongo: real card catalog from server/data/catalog.fixture.json (565 cards, 95 baby_unicorn).
    // Needed so Nursery distribution and reaction windows can be checked on real data (TC-026).
    // Test seed below stays as the last fallback: if the fixture is missing, behaviour is unchanged.
    if (Object.keys(dict).length === 0) {
      const fixture = loadCatalogFixture();
      for (const c of fixture) {
        const key = (c as any).id || (c as any)._id;
        if (key) dict[key] = c as any;
      }
    }

    // Last-resort test seed: no baby_unicorn and no Neigh cards in it.
    if (Object.keys(dict).length === 0) {
      const seed: Array<Partial<Card> & { id: string }> = [
        { id: 'c_basic_1', name: 'Базовый Единорог', type: 'basic_unicorn' as any, effects: [] as any },
        { id: 'c_magic_draw', name: 'Магия: Возьми 1', type: 'magic' as any, effects: [ { trigger: 'immediate', actions: [ { kind: 'add', source: 'deck', destination: 'hand', quantity: { value: 1 } } ] } ] as any },
        { id: 'c_magic_search', name: 'Магия: Поиск 1', type: 'magic' as any, effects: [ { trigger: 'immediate', actions: [ { kind: 'search', targets: { scope: 'self', zone: 'deck', quantity: { value: 1 } } } ] } ] as any },
        // Тестовая карта: Уничтожь 1 единорога у оппонента
        { id: 'c_magic_destroy1', name: 'Магия: Уничтожь 1', type: 'magic' as any, effects: [ { trigger: 'immediate', actions: [ { kind: 'destroy', targets: { scope: 'opponent', zone: 'stable', quantity: { value: 1 }, filters: { card_group: 'unicorn' } } } ] } ] as any },
        // Тестовая карта: Укради 1 единорога у оппонента
        { id: 'c_magic_steal1', name: 'Магия: Укради 1', type: 'magic' as any, effects: [ { trigger: 'immediate', actions: [ { kind: 'steal', from: { scope: 'opponent', zone: 'stable', quantity: { value: 1 }, filters: { card_group: 'unicorn' } }, to: { scope: 'self', zone: 'stable' } } ] } ] as any },
      ];
      for (const s of seed) (dict as any)[s.id] = s as Card;
    }
    // Флаги реакций по имени карты (таблица data/canReactFlags.ts) — единая точка наложения
    applyCanReactFlagsToDict(dict);

    const allIds = Object.keys(dict);
    const playerStates: PlayerState[] = players.map((p) => ({
      id: p.id,
      deck: [], // per-player decks not used with shared deck
      hand: [],
      discard: [],
      stable: [],
      nursery: [],
      field: [],
      action_points: 1,
    }));

    // Build a single shared deck for the whole table.
    // Число копий каждой карты берётся из настройки админки: card.deck_count (по умолчанию 1).
    // Карты с active === false и с deck_count <= 0 в колоду не попадают.
    // Baby-единороги в основную колоду не идут — они живут в отдельной колоде Nursery (см. ниже).
    let shared: string[] = [];
    for (const cid of allIds) {
      const card: any = (dict as any)[cid];
      if (card?.active === false) continue;
      if (isNurseryOnly(card)) continue;
      const rawCount: any = card?.deck_count;
      const n = Number(rawCount);
      const count = Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 1;
      for (let i = 0; i < count; i++) shared.push(cid);
    }
    // Shuffle shared deck
    for (let i = shared.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shared[i], shared[j]] = [shared[j], shared[i]];
    }

    // Отдельная колода Nursery: baby-единороги по копиям из той же настройки админки.
    const nurseryIds: string[] = [];
    for (const cid of allIds) {
      const card: any = (dict as any)[cid];
      if (!isNurseryOnly(card)) continue;
      if (card?.active === false) continue;
      if (req.body?.ruleset === 'playtest_mvp' && !isPlaytestMvpNurseryCard(card)) continue;
      const rawCount: any = card?.deck_count;
      const n = Number(rawCount);
      const count = Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 1;
      for (let i = 0; i < count; i++) nurseryIds.push(cid);
    }

    const ruleset = req.body?.ruleset === 'playtest_mvp' ? 'playtest_mvp' : 'full_catalog';
    if (ruleset === 'playtest_mvp') {
      shared = shared.filter((cardId) => isPlaytestMvpBasicCard(dict[cardId]));
      const eligibleNursery = nurseryIds.filter((cardId) => isPlaytestMvpNurseryCard(dict[cardId]));
      nurseryIds.splice(0, nurseryIds.length, ...eligibleNursery);
    }
    const state: GameState = {
      players: playerStates,
      turn: { currentPlayerId: playerStates[0].id, phase: 'begin_turn', has_drawn: false },
      cards: dict,
      deck: shared,
      discard: [],
      nursery: nurseryIds,
      ...(ruleset === 'playtest_mvp' ? { ruleset, flow: createGameFlow('active_turn', playerStates[0].id) } : {}),
    };
    const bus = new EventBus();

    const id = makeId();
    games.set(id, { state, bus, logs: [], pending: null });

    // After shuffle, optionally place seedTop cards on top of the SHARED deck (top is end of array)
    // For now, only the first provided non-empty seedTop is respected (prototype helper)
    const firstSeed = players.find(p => (p as any).seedTop && (p as any).seedTop.length) as any;
    if (firstSeed?.seedTop?.length) {
      for (const cid of firstSeed.seedTop as string[]) {
        const pos = state.deck!.indexOf(cid);
        if (pos !== -1) {
          state.deck!.splice(pos, 1);
          state.deck!.push(cid);
        }
      }
    }

    // Каждый игрок начинает с Baby Unicorn в стойле. Baby берётся из колоды Nursery,
    // основная колода baby не содержит (см. сборку shared выше).
    // Если в каталоге нет baby-карты — заводим служебную, чтобы старт игры не падал.
    // Каждый игрок получает СВОЮ копию из Nursery: брать один и тот же babyId на всех нельзя,
    // иначе один экземпляр оказывается в стойлах всех игроков, а Nursery теряет 1 карту вместо N.
    if (!state.nursery) state.nursery = [];
    const nursery = state.nursery;
    state.players.forEach((ps, i) => {
      let idx = nursery.findIndex((cid: string) => isNurseryOnly((dict as any)[cid]));
      let babyId: string;
      if (idx !== -1) {
        babyId = nursery[idx];
        nursery.splice(idx, 1);
      } else {
        // Nursery исчерпан — заводим служебную копию, чтобы игрок не остался без стойла
        babyId = 'c_baby_unicorn_' + (i + 1);
        (dict as any)[babyId] = { id: babyId, name: 'Малыш Единорог', type: 'baby_unicorn', source_zone: 'nursery_only', effects: [] } as any;
      }
      ps.stable.push(babyId);
    });

    // Draw 5 each as a starting hand
    for (const ps of state.players) {
      for (let i = 0; i < 5; i++) {
        const top = state.deck!.pop();
        if (top) ps.hand.push(top);
      }
    }

    // Emit create event (optional initial broadcast)
    try { const io: any = (req.app as any).get('io'); io?.to?.(`game:${id}`)?.emit?.('state_update', { id, state }); } catch {}
    res.status(201).json({ id, state });
  } catch (e) {
    res.status(500).json({ message: 'Failed to create game' });
  }
});

// GET /api/game/:id
router.get('/:id', (req, res) => {
  const g = games.get(req.params.id);
  if (!g) return res.status(404).json({ code: 'game_not_found',  message: 'Game not found' });
  res.json(g.state);
});

// GET /api/game/:id/discard?playerId=...
// Возвращает массив cardIds из сброса: общий (state.discard) или конкретного игрока (player.discard)
router.get('/:id/discard', (req, res) => {
  const entry = games.get(req.params.id);
  if (!entry) return res.status(404).json({ code: 'game_not_found',  message: 'Game not found' });
  const { state } = entry;
  const playerId = req.query.playerId ? String(req.query.playerId) : '';
  if (playerId) {
    const p = state.players.find(pl => pl.id === playerId);
    if (!p) return res.status(404).json({ code: 'player_not_found',  message: 'Player not found' });
    return res.json({ discard: p.discard.slice(), topAtEnd: true });
  }
  return res.json({ discard: (state.discard || []).slice(), topAtEnd: true });
});

// GET /api/game/:id/effectTargetOptions?sourceCardId=...&effectIdx=...&actionPart=from|targets
// Возвращает варианты целей для конкретного эффекта карты (например, выбор карты из сброса на on_turn_start)
router.get('/:id/effectTargetOptions', (req, res) => {
  const entry = games.get(req.params.id);
  if (!entry) return res.status(404).json({ code: 'game_not_found',  message: 'Game not found' });
  const { state } = entry;
  const current = state.players.find(p => p.id === state.turn.currentPlayerId)!;
  const sourceCardId = String(req.query.sourceCardId || '');
  const effectIdx = Number(req.query.effectIdx ?? -1);
  const actionPart = String(req.query.actionPart || 'from'); // селектор берём из from или targets
  if (!sourceCardId) return res.status(400).json({ code: 'source_card_id_required',  message: 'sourceCardId required' });
  const card = state.cards[sourceCardId] as any;
  if (!card) return res.status(404).json({ code: 'card_not_found',  message: 'Card not found' });
  const effects = (card.effects as any[]) || [];
  if (effectIdx < 0 || effectIdx >= effects.length) return res.status(400).json({ code: 'invalid_effect_idx',  message: 'Invalid effectIdx' });
  const eff = effects[effectIdx] as any;
  if (!eff || !Array.isArray(eff.actions)) return res.json({ targets: [] });
  // Берём первую action, содержащую указанный селектор
  const action = eff.actions.find((a: any) => a && (a[actionPart] || a.targets)) as any;
  const sel = (action?.[actionPart]) || action?.targets || {};
  const scope = String(sel?.scope || 'self');
  const zone = String(sel?.zone || 'stable');
  const group = sel?.filters?.card_group as string | undefined;
  let owners = [] as typeof state.players;
  switch (scope) {
    case 'self': owners = [current]; break;
    case 'opponent': owners = state.players.filter(p => p.id !== current.id); break;
    case 'any_player':
    case 'all_players': owners = state.players.slice(); break;
    default: owners = [current]; break;
  }
  const zoneGetter = (p: any): string[] => zone === 'stable' ? p.stable
    : zone === 'hand' ? p.hand
    : zone === 'discard' ? p.discard
    : zone === 'nursery' ? p.nursery
    : zone === 'field' ? p.field
    : zone === 'deck' ? (state.deck || [])
    : [];
  const result: string[] = [];
  for (const own of owners) {
    const arr = zoneGetter(own);
    for (const id of arr) {
      const c = state.cards[id] as any;
      if (matchesCardGroup(c, group)) result.push(id);
    }
  }
  return res.json({ targets: result, selector: { scope, zone, filters: sel?.filters || null } });
});

// GET /api/game/:id/targetOptions?cardId=...&kind=destroy
// Returns a list of valid target cardIds for the specified card's first matching action (defaults to destroy)
router.get('/:id/targetOptions', (req, res) => {
  const entry = games.get(req.params.id);
  if (!entry) return res.status(404).json({ code: 'game_not_found',  message: 'Game not found' });
  const { state } = entry;
  const current = state.players.find(p => p.id === state.turn.currentPlayerId)!;
  const cardId = String(req.query.cardId || '');
  const kind = String(req.query.kind || 'destroy');
  const mode = String(req.query.mode || 'cards'); // 'cards' | 'players'
  if (!cardId) return res.status(400).json({ code: 'card_id_required',  message: 'cardId required' });
  const card = state.cards[cardId] as any;
  if (!card) return res.status(404).json({ code: 'card_not_found',  message: 'Card not found' });
  const effects = (card.effects as any[]) || [];
  const eff = effects.find((ef) => (ef.trigger === 'on_play' || ef.trigger === 'immediate') && Array.isArray(ef.actions) && ef.actions.some((a: any) => a.kind === kind));
  if (!eff) return res.json({ targets: [] });
  const action = eff.actions.find((a: any) => a.kind === kind) as any;
  // Player-selection mode: return candidate playerIds for destination (to.scope) or selector scope
  if (mode === 'players') {
    const to = action?.to || {};
    const scope = String((to?.scope ?? (action?.targets?.scope)) || 'opponent');
    let owners = [] as typeof state.players;
    switch (scope) {
      case 'self': owners = [current]; break;
      case 'opponent': owners = state.players.filter(p => p.id !== current.id); break;
      case 'any_player':
      case 'all_players': owners = state.players.slice(); break;
      default: owners = [current]; break;
    }
    return res.json({ players: owners.map(p => p.id) });
  }
  const sel = action?.targets || action?.from || {};
  const scope = String(sel?.scope || 'opponent');
  const zone = String(sel?.zone || 'stable');
  const group = sel?.filters?.card_group as string | undefined;
  let owners = [] as typeof state.players;
  switch (scope) {
    case 'self': owners = [current]; break;
    case 'opponent': owners = state.players.filter(p => p.id !== current.id); break;
    case 'any_player':
    case 'all_players': owners = state.players.slice(); break;
    default: owners = [current]; break;
  }
  const result: string[] = [];
  for (const p of owners) {
    let arr: string[] = [];
    if (zone === 'stable') arr = p.stable;
    else if (zone === 'hand') arr = p.hand;
    else if (zone === 'discard') arr = p.discard;
    else if (zone === 'nursery') arr = p.nursery;
    else if (zone === 'field') arr = p.field;
    else if (zone === 'deck') arr = state.deck || [];
    else arr = [];
    for (const id of arr) {
      const c = state.cards[id] as any;
      if (matchesCardGroup(c, group)) result.push(id);
    }
  }
  res.json({ targets: result });
});


// POST /api/game/:id/turnStart
// resolve on_turn_start effects for current player; stays in begin_turn
router.post('/:id/turnStart', async (req, res) => {
  const gameId = String(req.params.id);
  const entry = games.get(gameId);
  if (!entry) return res.status(404).json({ code: 'game_not_found',  message: 'Game not found' });
  if (entry.state.ruleset === 'playtest_mvp') return res.status(400).json({ code: 'action_not_available_in_playtest_mvp', message: 'Turn-start effects are not available in playtest MVP' });
  if (entry.state.turn.phase !== 'begin_turn') {
    return res.status(400).json({ code: 'not_in_begin_turn',  message: 'Not in begin_turn' });
  }
  if (!entry.state.players.some(player => player.id === entry.state.turn.currentPlayerId)) {
    return res.status(400).json({ code: 'bad_request', message: 'Current player not found' });
  }
  try {
    const result = await runGameTransaction(gameId, async (working, transaction) => {
      if (working.state.ruleset === 'playtest_mvp') throw { http: 400, code: 'action_not_available_in_playtest_mvp', message: 'Turn-start effects are not available in playtest MVP' };
      if (working.state.turn.phase !== 'begin_turn') throw { http: 400, code: 'not_in_begin_turn', message: 'Not in begin_turn' };
      const { ctx, current } = ctxFor(gameId, transaction)!;
      if (!current) throw { http: 400, code: 'bad_request', message: 'Current player not found' };
      const prompts = await triggerTurnStartEffects(ctx, current.id);
      if (prompts.length > 0) {
        working.pending = { kind: 'prompt', actorId: current.id, prompts } as PendingPrompt;
        transaction.stagePublish(committed => {
          try {
            const io: any = (req.app as any).get('io');
            io?.to?.(`game:${gameId}`)?.emit?.('pending_update', committed.pending);
          } catch {}
        });
      }
      working.logs.push({ t: Date.now(), type: 'play', playerId: current.id, details: { turnStartResolved: prompts.length === 0 } });
      const winnerStart = checkWin(working.state);
      if (winnerStart && !(working.state as any).winnerId) (working.state as any).winnerId = winnerStart;
      transaction.stagePublish(committed => {
        try {
          const io: any = (req.app as any).get('io');
          io?.to?.(`game:${gameId}`)?.emit?.('state_update', committed.state);
          io?.to?.(`game:${gameId}`)?.emit?.('logs_update', committed.logs.slice(-100));
        } catch {}
      });
      return { state: working.state, pending: working.pending };
    });
    return res.json(result);
  } catch (error: any) {
    const status = Number(error?.http) || 500;
    if (status >= 500) {
      console.error(error);
      return res.status(500).json({ message: 'Internal server error' });
    }
    return res.status(status).json({ code: error?.code, message: error?.message || 'Request rejected' });
  }
});

// POST /api/game/:id/draw -> официальный добор; вся логика в gameService.drawCard
// (одна реализация на REST и socket, задача 6b-3c-1)
router.post('/:id/draw', async (req, res) => {
  const gameId = String(req.params.id);
  const entry = games.get(gameId);
  if (!entry) return res.status(404).json({ code: 'game_not_found',  message: 'Game not found' });
  // REST playerId не передаёт — подставляем текущего, чужие ходы отсекает сервис
  const playerId = String(req.body?.playerId || '') || entry.state.turn.currentPlayerId;
  try {
    const state = await runGameTransaction(gameId, async (_working, transaction) => {
      const result = await drawCard(gameId, playerId, { via: 'rest' }, transaction);
      if (!result.ok) {
        // Сервисный отказ должен выбросить транзакцию целиком, не фиксируя даже revision.
        const error: any = new Error(result.message);
        error.http = result.http;
        error.code = result.code;
        error.extra = result.extra;
        throw error;
      }
      transaction.stagePublish(committed => {
        try {
          const io: any = (req.app as any).get('io');
          io?.to?.(`game:${gameId}`)?.emit?.('state_update', committed.state);
          io?.to?.(`game:${gameId}`)?.emit?.('logs_update', committed.logs.slice(-100));
        } catch {}
      });
      return result.state;
    });
    return res.json(state);
  } catch (error: any) {
    const status = Number(error?.http ?? error?.status) || 500;
    if (status >= 500) {
      console.error(error);
      return res.status(500).json({ message: 'Internal server error' });
    }
    // Сохраняем прежний REST-формат ошибок drawCard, включая дополнительные поля.
    const payload: any = { message: error?.message || 'Request rejected' };
    if (error?.code) payload.code = String(error.code).toLowerCase();
    if (error?.extra) Object.assign(payload, error.extra);
    return res.status(status).json(payload);
  }
});

// POST /api/game/:id/turnStart/activate { sourceCardId: string, effectIdx: number, targets?: string[], targetPlayerId?: string }
// Активирует опциональный on_turn_start эффект через кнопку на карте: ищет соответствующий промпт и создаёт окно реакции
router.post('/:id/turnStart/activate', async (req, res) => {
  const gameId = String(req.params.id);
  const entry = games.get(gameId);
  if (!entry) return res.status(404).json({ code: 'game_not_found', message: 'Game not found' });
  const { state } = entry;
  if (state.turn.phase !== 'begin_turn') return res.status(400).json({ code: 'not_in_begin_turn', message: 'Not in begin_turn' });
  if (!entry.pending || (entry.pending as any).kind !== 'prompt') return res.status(400).json({ code: 'no_pending_prompt', message: 'No pending prompt' });
  const initialPending = entry.pending as PendingPrompt;
  const currentPid = state.turn.currentPlayerId;
  if (initialPending.actorId !== currentPid) return res.status(403).json({ code: 'not_your_prompt', message: 'Not your prompt' });
  const sourceCardId = String(req.body?.sourceCardId || '');
  const effectIdx = Number.isInteger(req.body?.effectIdx) ? Number(req.body.effectIdx) : -1;
  if (!sourceCardId || effectIdx < 0) return res.status(400).json({ code: 'source_card_id_effect_idx_required', message: 'sourceCardId and effectIdx required' });
  const initialPromptIndex = initialPending.prompts.findIndex(prompt => prompt.sourceCardId === sourceCardId && prompt.effectIdx === effectIdx);
  if (initialPromptIndex === -1) return res.status(404).json({ code: 'prompt_not_found_for_card_effect', message: 'Prompt not found for card/effect' });
  const initialEffect = (state.cards[sourceCardId] as any)?.effects?.[effectIdx];
  if (!initialEffect || initialEffect.trigger !== 'on_turn_start') return res.status(400).json({ code: 'effect_not_on_turn_start', message: 'Effect is not on_turn_start' });

  const targets: string[] = Array.isArray(req.body?.targets) ? req.body.targets.map(String) : [];
  const targetPlayerId: string | undefined = req.body?.targetPlayerId ? String(req.body.targetPlayerId) : undefined;
  try {
    const result = await runGameTransaction(gameId, async (working, transaction) => {
      const workingState = working.state;
      if (workingState.turn.phase !== 'begin_turn') throw { http: 400, code: 'not_in_begin_turn', message: 'Not in begin_turn' };
      const pending = working.pending as PendingPrompt | null;
      if (!pending || pending.kind !== 'prompt') throw { http: 400, code: 'no_pending_prompt', message: 'No pending prompt' };
      const actorId = workingState.turn.currentPlayerId;
      if (pending.actorId !== actorId) throw { http: 403, code: 'not_your_prompt', message: 'Not your prompt' };
      const promptIndex = pending.prompts.findIndex(prompt => prompt.sourceCardId === sourceCardId && prompt.effectIdx === effectIdx);
      if (promptIndex === -1) throw { http: 404, code: 'prompt_not_found_for_card_effect', message: 'Prompt not found for card/effect' };
      const actor = workingState.players.find(player => player.id === actorId);
      const effect = (workingState.cards[sourceCardId] as any)?.effects?.[effectIdx] as any;
      if (!actor) throw { http: 400, code: 'bad_request', message: 'Current player not found' };
      if (!effect || effect.trigger !== 'on_turn_start') throw { http: 400, code: 'effect_not_on_turn_start', message: 'Effect is not on_turn_start' };

      // Удаляем prompt только из рабочей копии после проверки trigger.
      pending.prompts.splice(promptIndex, 1);
      const uncounterable = !!effect.uncounterable;
      const hasSteal = uncounterable && Array.isArray(effect.actions) && effect.actions.some((action: any) => action?.kind === 'steal');
      if (!uncounterable || hasSteal) {
        working.pending = {
          kind: 'turn_start_effect',
          actorId: actor.id,
          sourceCardId,
          effectIdx,
          uncounterable,
          ...(hasSteal ? { allow_intercept: true } : {}),
          ...(targets.length ? { preTargets: targets } : {}),
          ...(targetPlayerId ? { preTargetPlayerId: targetPlayerId } : {}),
          expiresAt: Date.now() + 5000,
        } as any;
        transaction.stageTimerSchedule(() => schedulePendingResolution(gameId, 5000));
        transaction.stagePublish(committed => {
          try {
            const io: any = (req.app as any).get('io');
            io?.to?.(`game:${gameId}`)?.emit?.('pending_update', committed.pending);
          } catch {}
        });
        return { state: workingState, pending: working.pending };
      }

      const { ctx } = ctxFor(gameId, transaction)!;
      if (targets.length) {
        (ctx as any).selectedTargets = (ctx as any).selectedTargets || {};
        (ctx as any).selectedTargets[sourceCardId] = targets;
      }
      if (targetPlayerId) {
        (ctx as any).selectedPlayers = (ctx as any).selectedPlayers || {};
        (ctx as any).selectedPlayers[sourceCardId] = targetPlayerId;
      }
      await resolveEffect(ctx, actor, sourceCardId, effect);
      working.logs.push({ t: Date.now(), type: 'turn_start_effect', playerId: actor.id, details: { sourceCardId, effectIdx, auto: true } });
      if (!pending.prompts.length) working.pending = null;
      transaction.stagePublish(committed => {
        try {
          const io: any = (req.app as any).get('io');
          io?.to?.(`game:${gameId}`)?.emit?.('state_update', committed.state);
          io?.to?.(`game:${gameId}`)?.emit?.('pending_update', committed.pending);
          io?.to?.(`game:${gameId}`)?.emit?.('logs_update', committed.logs.slice(-100));
        } catch {}
      });
      return { state: workingState, pending: working.pending };
    });
    return res.json(result);
  } catch (error: any) {
    const status = Number(error?.http ?? error?.status) || 500;
    if (status >= 500) {
      console.error(error);
      return res.status(500).json({ message: 'Internal server error' });
    }
    return res.status(status).json({ code: error?.code, message: error?.message || 'Request rejected' });
  }
});

// POST /api/game/:id/turnStart/choose { choice: 'use'|'skip', promptIndex?: number, targets?: string[], targetPlayerId?: string }
router.post('/:id/turnStart/choose', async (req, res) => {
  const gameId = String(req.params.id);
  if (!games.has(gameId)) return res.status(404).json({ code: 'game_not_found', message: 'Game not found' });
  const choice = String(req.body?.choice || 'skip') as 'use'|'skip';
  const idx = Number.isInteger(req.body?.promptIndex) ? Number(req.body.promptIndex) : 0;
  try {
    const result = await runGameTransaction(gameId, async (working, transaction) => {
      const entry = working;
      const { state } = working;
      if (state.turn.phase !== 'begin_turn') throw { http: 400, code: 'not_in_begin_turn', message: 'Not in begin_turn' };
      if (!working.pending || (working.pending as any).kind !== 'prompt') throw { http: 400, code: 'no_pending_prompt', message: 'No pending prompt' };
      const pp = working.pending as PendingPrompt;
      const currentPid = state.turn.currentPlayerId;
      if (pp.actorId !== currentPid) throw { http: 403, code: 'not_your_prompt', message: 'Not your prompt' };
      if (!pp.prompts.length) throw { http: 400, code: 'no_prompts_to_resolve', message: 'No prompts to resolve' };
      if (idx < 0 || idx >= pp.prompts.length) throw { http: 400, code: 'invalid_prompt_index', message: 'Invalid prompt index' };
      const prompt = pp.prompts[idx];
  // Execute effect if chosen
  if (choice === 'use') {
    const { ctx, current } = ctxFor(gameId, transaction)!;
    // Проброс явного выбора целей/получателя
    const targets: string[] = Array.isArray(req.body?.targets) ? req.body.targets.map(String) : [];
    const targetPlayerId: string | undefined = req.body?.targetPlayerId ? String(req.body.targetPlayerId) : undefined;
    if (targets.length > 0) {
      (ctx as any).selectedTargets = (ctx as any).selectedTargets || {};
      (ctx as any).selectedTargets[prompt.sourceCardId] = targets;
    }
    if (targetPlayerId) {
      (ctx as any).selectedPlayers = (ctx as any).selectedPlayers || {};
      (ctx as any).selectedPlayers[prompt.sourceCardId] = targetPlayerId;
    }
    const player = state.players.find(p => p.id === current.id)!;
    const card = state.cards[prompt.sourceCardId] as any;
    if (card && Array.isArray(card.effects)) {
      const eff = (card.effects as any[])[prompt.effectIdx] as any;
      if (eff && eff.trigger === 'on_turn_start') {
        const typeStr = String(card.type || '');
        // Единорог определяется единым словарём (engine/unicornTypes.ts), а не местным списком:
        // прежний список включал тип 'unicorn', которого нет ни в одном каталоге v2.
        const isUnicornType = isUnicornCard(typeStr);
        const uncounterable = !!eff.uncounterable;
        // Предвалидация: если в эффекте есть discard с требуемым количеством, убедимся, что карт хватает
        try {
          const discardAct = Array.isArray(eff.actions) ? (eff.actions as any[]).find(a => String(a?.kind) === 'discard') : undefined;
          if (discardAct && discardAct.targets) {
            const sel: any = discardAct.targets;
            const qty = Number(sel?.quantity?.value ?? 1);
            const zone = String(sel?.zone || 'hand');
            const group = sel?.filters?.card_group as string | undefined;
            // Поддерживаем только self для discard в on_turn_start (что соответствует текущим тестам)
            const srcArr = zone === 'hand' ? player.hand : zone === 'stable' ? player.stable : [];
            let candidates = 0;
            for (const id of srcArr) {
              const c = state.cards[id] as any;
              if (cardMatchesGroup(c as any, group)) candidates++;
            }
            if (candidates < qty) {
              throw { http: 422, code: 'not_enough_cards_to_discard', message: `Not enough cards to discard (${candidates}/${qty})` };
            }
          }
        } catch (error: any) {
          if (error?.http) throw error;
        }
        if (!uncounterable && isUnicornType) {
          // auto-cancel by opponent Hypnorog if available
          // Правило Гипнорога: гасит тот соперник, у кого в стойле карта с blocks_unicorn_effects,
          // а не первый по списку игроков: при 3+ игроках первый соперник мог быть без Гипнорога.
          const opponent = state.players.find(p => p.id !== player.id && (p.stable || []).some(cid => {
            const c = state.cards[cid] as any;
            return c && (c.blocks_unicorn_effects === true);
          })) || null;
          if (opponent) {
            if ((opponent.hand?.length || 0) > 0) {
              const dcard = opponent.hand.shift() as string;
              opponent.discard.push(dcard);
              entry.logs.push({ t: Date.now(), type: 'react', playerId: opponent.id, details: { kind: 'hypnorog:auto_cancel', source: prompt.sourceCardId, discardCardId: dcard } });
              transaction.stagePublish(committed => {
                try {
                  const io: any = (req.app as any).get('io');
                  io?.to?.(`game:${gameId}`)?.emit?.('state_update', committed.state);
                  io?.to?.(`game:${gameId}`)?.emit?.('logs_update', committed.logs.slice(-100));
                } catch {}
              });
              return { state: working.state, pending: working.pending };
            }
          }
        }
        // No auto-cancel -> execute immediately
        await resolveEffect(ctx, player, prompt.sourceCardId, eff);
      }
    }
  }
  // Удаляем промпт после обработки выбора
  pp.prompts.splice(idx, 1);
  // If no more prompts, clear pending
  if (pp.prompts.length === 0) {
    entry.pending = null;
  }
  transaction.stagePublish(committed => {
    try {
      const io: any = (req.app as any).get('io');
      io?.to?.(`game:${gameId}`)?.emit?.('state_update', committed.state);
      io?.to?.(`game:${gameId}`)?.emit?.('pending_update', committed.pending);
    } catch {}
  });
  return { state: working.state, pending: working.pending };
});
return res.json(result);
} catch (error: any) {
  const status = Number(error?.http ?? error?.status) || 500;
  if (status >= 500) return res.status(500).json({ message: 'Internal server error' });
  const payload: any = { message: error?.message || 'Request rejected' };
  if (error?.code) payload.code = String(error.code).toLowerCase();
  if (error?.extra) Object.assign(payload, error.extra);
  return res.status(status).json(payload);
}
});


// POST /api/game/:id/react/redirect { byPlayerId?: string, instantCardId?: string, toTargetId: string }
router.post('/:id/react/redirect', async (req, res) => {
  // 6b-3c-2: движок реакции в gameService, роут только транспорт
  const outcome = await reactRedirect(req.params.id, req.body, (req.app as any).get('io'));
  return res.status(outcome.http).json(outcome.body);
});

// POST /api/game/:id/react/intercept_steal { byPlayerId?: string, instantCardId?: string, receiverPlayerId?: string }
router.post('/:id/react/intercept_steal', async (req, res) => {
  // 6b-3c-2: движок реакции в gameService, роут только транспорт
  const outcome = await reactInterceptSteal(req.params.id, req.body, (req.app as any).get('io'));
  return res.status(outcome.http).json(outcome.body);
});

// POST /api/game/:id/playWithTargets — временно заблокировано решением A.4.
router.post('/:id/playWithTargets', (_req: Request, res: Response) => {
  return res.status(400).json({ code: 'BLOCKED', message: 'playWithTargets is temporarily unavailable' });
});

// POST /api/game/:id/play { cardId: string }
router.post('/:id/play', async (req, res) => {
  const cardId = String(req.body?.cardId || '');
  // REST передаёт текущего игрока: проверка чужих ходов остаётся за сервисом
  const entry0 = games.get(String(req.params.id));
  if (!entry0) return res.status(404).json({ code: 'game_not_found',  message: 'Game not found' });
  const preflightPlayer = entry0.state.players.find((p) => p.id === entry0.state.turn.currentPlayerId);
  const preflightCard = entry0.state.cards[cardId] as any;
  const preflightEffects = Array.isArray(preflightCard?.effects) ? preflightCard.effects : [];
  const hasSacrificeEffect = preflightEffects.some((effect: any) =>
    (effect?.trigger === 'on_play' || effect?.trigger === 'immediate') &&
    Array.isArray(effect.actions) && effect.actions.some((action: any) => action?.kind === 'sacrifice')
  );
  const canTriggerSacrificeReaction = entry0.state.players.some((player) =>
    player.id !== preflightPlayer?.id && player.stable.some((sourceCardId) => {
      const source = entry0.state.cards[sourceCardId] as any;
      return Array.isArray(source?.effects) && source.effects.some((effect: any) => effect?.trigger === 'on_opponent_sacrifices');
    })
  );
  const skippedPlay = Array.isArray((entry0.state.turn as any).skippedPhases) && (entry0.state.turn as any).skippedPhases.includes('play');
  if (
    hasSacrificeEffect && canTriggerSacrificeReaction && preflightPlayer?.hand.includes(cardId) &&
    entry0.state.turn.phase === 'action' && preflightPlayer.action_points > 0 && !skippedPlay
  ) {
    return res.status(400).json({ code: 'BLOCKED', message: 'Sacrifice-trigger paths are not available in V2' });
  }
  const playerId = isPlaytestMvpState(entry0.state)
    ? String(req.body?.playerId || '')
    : entry0.state.turn.currentPlayerId;
  // Цели оплаты стоимости из тела запроса: без них ctx пересоздаётся и 409 не закрыть
  const chosenCostTargets = req.body?.chosenCostTargets;
  // Цель розыгрыша (upgrade/downgrade) и цели эффектов тоже приходят телом:
  // без них /play всегда отвечал 409 на downgrade и клал карту в стойло актора.
  const targetPlayerId = req.body?.targetPlayerId ? String(req.body.targetPlayerId) : undefined;
  const targets = Array.isArray(req.body?.targets) ? (req.body.targets as unknown[]).map((t) => String(t)) : undefined;
  try {
    const result = await runGameTransaction(String(req.params.id), async (working, transaction) => {
      const outcome = await playCard(String(req.params.id), playerId, cardId, { chosenCostTargets, targetPlayerId, targets }, transaction);
      if (!outcome.ok) {
        const error: any = new Error(outcome.message);
        error.http = outcome.http;
        error.code = outcome.code;
        error.extra = outcome.extra;
        throw error;
      }
      transaction.stagePublish(committed => {
        try {
          const io: any = (req.app as any).get('io');
          if (outcome.pending) {
            io?.to?.(`game:${req.params.id}`)?.emit?.('pending_update', committed.pending);
            io?.to?.(`game:${req.params.id}`)?.emit?.('logs_update', committed.logs.slice(-100));
          } else {
            io?.to?.(`game:${req.params.id}`)?.emit?.('state_update', committed.state);
            io?.to?.(`game:${req.params.id}`)?.emit?.('logs_update', committed.logs.slice(-100));
          }
        } catch {}
      });
      return { state: working.state, logs: working.logs, pending: outcome.pending };
    });
    if (result.pending) return res.json({ pending: result.pending, state: result.state });
    return res.json(result.state);
  } catch (error: any) {
    const status = Number(error?.http ?? error?.status) || 500;
    if (status >= 500) {
      console.error(error);
      return res.status(500).json({ message: 'Internal server error' });
    }
    const payload: any = { message: error?.message || 'Request rejected' };
    if (error?.code) payload.code = String(error.code).toLowerCase();
    if (error?.extra) Object.assign(payload, error.extra);
    return res.status(status).json(payload);
  }
});

// POST /api/game/:id/endTurn
router.post('/:id/endTurn', async (req, res) => {
  const gameId = String(req.params.id);
  if (!games.has(gameId)) return res.status(404).json({ message: 'Game not found' });
  try {
    const result = await runGameTransaction(gameId, async (working, transaction) => {
      const outcome = await endTurn(gameId, req.body?.playerId ? String(req.body.playerId) : undefined, transaction);
      if (!outcome.ok) {
        const error: any = new Error(outcome.message);
        error.http = outcome.http;
        error.code = outcome.code;
        error.extra = outcome.extra;
        throw error;
      }
      transaction.stagePublish(committed => {
        try {
          const io: any = (req.app as any).get('io');
          if (outcome.pending) io?.to?.(`game:${gameId}`)?.emit?.('pending_update', committed.pending);
          else io?.to?.(`game:${gameId}`)?.emit?.('state_update', committed.state);
          io?.to?.(`game:${gameId}`)?.emit?.('logs_update', committed.logs.slice(-100));
        } catch {}
      });
      return { state: working.state, logs: working.logs, pending: working.pending };
    });
    if (result.pending) return res.json({ pending: result.pending, state: result.state });
    return res.json(result.state);
  } catch (error: any) {
    const status = Number(error?.http ?? error?.status) || 500;
    if (status >= 500) {
      console.error(error);
      return res.status(500).json({ message: 'Internal server error' });
    }
    const payload: any = { message: error?.message || 'Request rejected' };
    if (error?.code) payload.code = String(error.code).toLowerCase();
    if (error?.extra) Object.assign(payload, error.extra);
    return res.status(status).json(payload);
  }
});

// GET /api/game/:id/logs
router.get('/:id/logs', (req, res) => {
  const entry = games.get(req.params.id);
  if (!entry) return res.status(404).json({ code: 'game_not_found',  message: 'Game not found' });
  res.json(entry.logs.slice(-100));
});

export default router;

// ========== Extensions: pass-draw, discard, and simple reaction window ==========

// Helper to execute a play now (used by direct play and resolvePending)

// POST /api/game/:id/passDraw
// Action-phase substitute: draw 1 card instead of playing a card (consumes 1 action point)
router.post('/:id/passDraw', async (req, res) => {
  const gameId = String(req.params.id);
  const entry = games.get(gameId);
  if (!entry) return res.status(404).json({ code: 'game_not_found',  message: 'Game not found' });
  const initialPlayer = entry.state.players.find((p) => p.id === entry.state.turn.currentPlayerId);
  if (!initialPlayer) return res.status(400).json({ code: 'current_player_not_found', message: 'Current player not found' });
  if (entry.state.turn.phase !== 'action') {
    return res.status(400).json({ code: 'not_in_action_phase',  message: 'Not in action phase' });
  }
  if (initialPlayer.action_points <= 0) {
    return res.status(400).json({ code: 'no_action_points',  message: 'No action points' });
  }
  try {
    const state = await runGameTransaction(gameId, async (working) => {
      const player = working.state.players.find((p) => p.id === working.state.turn.currentPlayerId);
      if (!player) throw { http: 400, code: 'current_player_not_found', message: 'Current player not found' };
      if (working.state.turn.phase !== 'action') throw { http: 400, code: 'not_in_action_phase', message: 'Not in action phase' };
      if (player.action_points <= 0) throw { http: 400, code: 'no_action_points', message: 'No action points' };
      const top = working.state.deck?.pop();
      if (top) player.hand.push(top);
      player.action_points = Math.max(0, (player.action_points || 0) - 1);
      maybeEndOnDeckEmpty(working.state);
      working.logs.push({ t: Date.now(), type: 'draw', playerId: player.id, details: { mode: 'substitute', qty: 1 } });
      return working.state;
    });
    const committed = games.get(gameId)!;
    try {
      const io: any = (req.app as any).get('io');
      io?.to?.(`game:${gameId}`)?.emit?.('state_update', committed.state);
      io?.to?.(`game:${gameId}`)?.emit?.('logs_update', committed.logs.slice(-100));
    } catch {}
    return res.json(state);
  } catch (error: any) {
    const status = Number(error?.http) || 500;
    if (status >= 500) {
      console.error(error);
      return res.status(500).json({ message: 'Internal server error' });
    }
    return res.status(status).json({ code: error?.code, message: error?.message || 'Request rejected' });
  }
});

router.post('/:id/discard', async (req, res) => {
  const gameId = String(req.params.id);
  const entry = games.get(gameId);
  if (!entry) return res.status(404).json({ code: 'game_not_found',  message: 'Game not found' });
  const initialPlayer = entry.state.players.find((p) => p.id === entry.state.turn.currentPlayerId);
  if (!initialPlayer) return res.status(400).json({ code: 'current_player_not_found', message: 'Current player not found' });
  const cardId = String(req.body?.cardId || '');
  if (!(entry.state.turn.phase === 'action' || entry.state.turn.phase === 'end_turn')) {
    return res.status(400).json({ code: 'discard_not_in_action_or_end_turn',  message: 'Discard allowed only in action or end_turn' });
  }
  if (!initialPlayer.hand.includes(cardId)) return res.status(400).json({ code: 'card_not_in_hand',  message: 'Card not in hand' });
  try {
    const state = await runGameTransaction(gameId, async (working) => {
      const player = working.state.players.find((p) => p.id === working.state.turn.currentPlayerId);
      if (!player) throw { http: 400, code: 'current_player_not_found', message: 'Current player not found' };
      if (!(working.state.turn.phase === 'action' || working.state.turn.phase === 'end_turn')) {
        throw { http: 400, code: 'discard_not_in_action_or_end_turn', message: 'Discard allowed only in action or end_turn' };
      }
      const idx = player.hand.indexOf(cardId);
      if (idx === -1) throw { http: 400, code: 'card_not_in_hand', message: 'Card not in hand' };
      player.hand.splice(idx, 1);
      player.discard.push(cardId);
      working.logs.push({ t: Date.now(), type: 'discard', playerId: player.id, details: { cardId } });
      return working.state;
    });
    const committed = games.get(gameId)!;
    try {
      const io: any = (req.app as any).get('io');
      io?.to?.(`game:${gameId}`)?.emit?.('state_update', committed.state);
      io?.to?.(`game:${gameId}`)?.emit?.('logs_update', committed.logs.slice(-100));
    } catch {}
    return res.json(state);
  } catch (error: any) {
    const status = Number(error?.http) || 500;
    if (status >= 500) {
      console.error(error);
      return res.status(500).json({ message: 'Internal server error' });
    }
    return res.status(status).json({ code: error?.code, message: error?.message || 'Request rejected' });
  }
});

// --- Simple reaction window (Neigh) ---

// POST /api/game/:id/playWithWindow { cardId }
router.post('/:id/playWithWindow', async (req, res) => {
  const gameId = String(req.params.id);
  if (!games.has(gameId)) return res.status(404).json({ code: 'game_not_found',  message: 'Game not found' });
  try {
    const result = await runGameTransaction(gameId, async (entry, transaction) => {
      const { state } = entry;
      const actor = state.players.find((p) => p.id === state.turn.currentPlayerId)!;
      const cardId = String(req.body?.cardId || '');
      if (state.turn.phase !== 'action') throw { http: 400, code: 'not_in_action_phase', message: 'Not in action phase' };
      if (actor.action_points <= 0) throw { http: 400, code: 'no_action_points', message: 'No action points' };
      {
        const skipped = Array.isArray((state.turn as any).skippedPhases) ? ((state.turn as any).skippedPhases as string[]) : [];
        if (skipped.includes('play')) throw { http: 400, code: 'play_skipped_this_turn', message: 'Вы не можете разыгрывать карты в этом ходу' };
      }
      if (!cardId) throw { http: 400, code: 'card_id_required', message: 'cardId required' };
      if (entry.pending) throw { http: 400, code: 'another_action_pending', message: 'Another action pending' };
      const idx = actor.hand.indexOf(cardId);
      if (idx === -1) throw { http: 400, code: 'card_not_in_hand', message: 'Card not in hand' };
      // Detect whether the dangerous on_play effect (if any) is uncounterable
      const cdef = state.cards[cardId] as any;
      const ceffects = (cdef?.effects as any[]) || [];
      const dangerousEff = ceffects.find((ef) => (ef.trigger === 'on_play' || ef.trigger === 'immediate') && Array.isArray(ef.actions) && ef.actions.some((a: any) => ['destroy','steal','sacrifice'].includes(String(a.kind))));
      // Неотменяемость определяется свойствами карты или её эффекта, а не названием.
      const uncounterable = !!(dangerousEff && (dangerousEff as any).uncounterable)
        || (cdef as any).cannot_be_neighed === true
        || (cdef as any).static_properties?.cannot_be_neighed === true;
      entry.pending = { kind: 'play', actorId: actor.id, cardId, cancelLevel: 0, expiresAt: Date.now() + 5000, uncounterable } as any;
      entry.logs.push({ t: Date.now(), type: 'play', playerId: actor.id, details: { pending: 'play', cardId } });
      schedulePendingResolution(gameId, 10000, transaction);
      transaction.stagePublish(committed => {
        try {
          const io: any = (req.app as any).get('io');
          io?.to?.(`game:${gameId}`)?.emit?.('pending_update', committed.pending);
          io?.to?.(`game:${gameId}`)?.emit?.('logs_update', committed.logs.slice(-100));
        } catch {}
      });
      return { pending: entry.pending, state };
    });
    return res.json(result);
  } catch (error: any) {
    const status = Number(error?.http) || 500;
    if (status >= 500) {
      console.error(error);
      return res.status(500).json({ message: 'Internal server error' });
    }
    return res.status(status).json({ code: error?.code, message: error?.message || 'Request rejected' });
  }
});


// POST /api/game/:id/react/intercept { byPlayerId?: string, receiverPlayerId: string }
router.post('/:id/react/intercept', async (req, res) => {
  // 6b-3c-2: движок реакции в gameService, роут только транспорт
  const outcome = await reactIntercept(req.params.id, req.body, (req.app as any).get('io'));
  return res.status(outcome.http).json(outcome.body);
});

// POST /api/game/:id/react/prevent { byPlayerId?: string }
router.post('/:id/react/prevent', async (req, res) => {
  // 6b-3c-2: движок реакции в gameService, роут только транспорт
  const outcome = await reactPrevent(req.params.id, req.body, (req.app as any).get('io'));
  return res.status(outcome.http).json(outcome.body);
});

// POST /api/game/:id/react/ignore_target { byPlayerId?: string, targetId: string }
router.post('/:id/react/ignore_target', async (req, res) => {
  // 6b-3c-2: движок реакции в gameService, роут только транспорт
  const outcome = await reactIgnoreTarget(req.params.id, req.body, (req.app as any).get('io'));
  return res.status(outcome.http).json(outcome.body);
});

// POST /api/game/:id/react/neigh { byPlayerId?: string, instantCardId?: string }
router.post('/:id/react/neigh', async (req, res) => {
  // 6b-3c-2: движок реакции в gameService, роут только транспорт
  const outcome = await reactNeigh(req.params.id, req.body, (req.app as any).get('io'));
  return res.status(outcome.http).json(outcome.body);
});

// POST /api/game/:id/react/counter_neigh { byPlayerId?: string, instantCardId?: string }
router.post('/:id/react/counter_neigh', async (req, res) => {
  // 6b-3c-2: движок реакции в gameService, роут только транспорт
  const outcome = await reactCounterNeigh(req.params.id, req.body, (req.app as any).get('io'));
  return res.status(outcome.http).json(outcome.body);
});

// POST /api/game/:id/react/hypnorog { byPlayerId?: string, discardCardId: string }
router.post('/:id/react/hypnorog', async (req, res) => {
  // 6b-3c-2: движок реакции в gameService, роут только транспорт
  const outcome = await reactHypnorog(req.params.id, req.body, (req.app as any).get('io'));
  return res.status(outcome.http).json(outcome.body);
});

// POST /api/game/:id/react/rewind { byPlayerId?: string, instantCardId?: string }
router.post('/:id/react/rewind', async (req, res) => {
  // 6b-3c-2: движок реакции в gameService, роут только транспорт
  const outcome = await reactRewind(req.params.id, req.body, (req.app as any).get('io'));
  return res.status(outcome.http).json(outcome.body);
});

// POST /api/game/:id/react/super_neigh { byPlayerId?: string, instantCardId?: string }
router.post('/:id/react/super_neigh', async (req, res) => {
  // 6b-3c-2: движок реакции в gameService, роут только транспорт
  const outcome = await reactSuperNeigh(req.params.id, req.body, (req.app as any).get('io'));
  return res.status(outcome.http).json(outcome.body);
});

// POST /api/game/:id/react/frankencorn_intercept { byPlayerId: string }
// Способность Frankencorn: когда другой игрок пытается сыграть карту (окно 'play'),
// вы можете пожертвовать Frankencorn: остановить их карту, добавить её в свою руку и немедленно разыграть.
router.post('/:id/react/frankencorn_intercept', async (req, res) => {
  // 6b-3c-2: движок реакции в gameService, роут только транспорт
  const outcome = await reactFrankencornIntercept(req.params.id, req.body, (req.app as any).get('io'));
  return res.status(outcome.http).json(outcome.body);
});

// POST /api/game/:id/react/play_as_instant { byPlayerId: string, cardId: string }
// Разрешает разыгрывать карту из руки как мгновенную реакцию в чужое окно 'play',
// если карта поддерживает такой режим (флаг can_be_played_as_instant=true или известная карта Chronocorn)
router.post('/:id/react/play_as_instant', async (req, res) => {
  // 6b-3c-2: движок реакции в gameService, роут только транспорт
  const outcome = await reactPlayAsInstant(req.params.id, req.body, (req.app as any).get('io'));
  return res.status(outcome.http).json(outcome.body);
});

// POST /api/game/:id/react/shield { byPlayerId: string, instantCardId?: string }
// Shield может сыграть только актёр текущего окна; делает окно неотменяемым (uncounterable=true)
router.post('/:id/react/shield', async (req, res) => {
  // 6b-3c-2: движок реакции в gameService, роут только транспорт
  const outcome = await reactShield(req.params.id, req.body, (req.app as any).get('io'));
  return res.status(outcome.http).json(outcome.body);
});

// POST /api/game/:id/react/objection { byPlayerId: string, instantCardId?: string, discardCardId?: string }
// Objection возвращает отменяющее Ржание владельцу и запрещает ему Ржать до конца хода
router.post('/:id/react/objection', async (req, res) => {
  // 6b-3c-2: движок реакции в gameService, роут только транспорт
  const outcome = await reactObjection(req.params.id, req.body, (req.app as any).get('io'));
  return res.status(outcome.http).json(outcome.body);
});

// POST /api/game/:id/resolvePending
router.post('/:id/resolvePending', async (req, res) => {
  // 6b-3c-2: движок реакции в gameService, роут только транспорт
  const outcome = await resolvePendingNow(req.params.id, req.body, (req.app as any).get('io'));
  return res.status(outcome.http).json(outcome.body);
});
