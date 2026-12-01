import { EventBus } from './engine/events';
import { GameState, PlayerState } from './engine/state';
import { resolveEffect, ResolveContext, resolveActions, executeForceDiscard, maybeInterceptMagicToHand, completeDeferredDestroy, updateStableEffects, isPlayPrevented } from './engine/executor';
import { Card, Effect, Trigger } from '../../shared/src/types';
import { games, LogEntry, Pending } from './gameStore';
import type { GameEntry } from './gameStore';
import { claimPending, createPendingIdentity, runGameTransaction } from './engine/gameTransaction';
import type { GameTransactionContext, PendingClaim } from './engine/gameTransaction';
import { handLimitFor } from './engine/handLimit';
import { parseEnvelope } from './engine/continuation';
import type { Continuation } from './engine/continuation';
import { advanceGameFlowStep, isPlaytestMvpBasicCard, isPlaytestMvpState, PLAYTEST_MVP_EFFECTS, transitionGameFlow } from './engine/gameFlow';
// Единый расчёт победителя живёт в engine/leader.ts: сервис и engine/executor используют его же,
// чтобы не держать двух реализаций тай-брейкера.
import { isUnicorn, countUnicornsForWin, leaderByUnicorns, maybeEndOnDeckEmpty } from './engine/leader';
import { isUnicornCard, cardMatchesGroup, cardSubtypeTags } from './engine/unicornTypes';
// Порог победы считается от числа игроков: 2–5 → 7, 6–8 → 6 (src/game/config.ts).
// Своя копия числа здесь недопустима — из-за дублей правило «6 при 6–8» не работало.
import { getWinningScore, MIN_PLAYERS, MAX_PLAYERS } from './game/config';
export { isUnicorn, countUnicornsForWin, leaderByUnicorns, maybeEndOnDeckEmpty };

// Сервис игровых действий: единственное место, где живут правила розыгрыша карты
// и завершения хода. REST-роуты и (на следующем этапе) socket-слой зовут одно и то же.

// Helper: detect if a card has effects that should open a reaction window
import { triggerEnterEffectsFor, swapCandidatesFor, dispatchTrigger } from './engine/executor';

export function hasDangerousEffect(card: any): boolean {
  const effects = (card?.effects as any[]) || [];
  return effects.some(
    (ef: any) => (ef.trigger === 'on_play' || ef.trigger === 'immediate') && Array.isArray(ef.actions) && ef.actions.some((a: any) => ['destroy', 'steal', 'sacrifice'].includes(String(a.kind)))
  );
}

// BUG-SWAP-04 (07.11.2026): «игрока выбирает игрок» — токены каталога v2. Сравнений по имени
// карты нет: требование выбора распознаётся по данным (destination_player в действии swap).
export const CHOSEN_PLAYER_TOKENS: string[] = ['chosen', 'chosen_other', '$chosen_players'];

// Рекурсивный обход действий эффекта: swap может лежать внутри choice.options[].actions.
function collectActionsDeep(actions: any[], out: any[] = []): any[] {
  for (const a of actions || []) {
    if (!a || typeof a !== 'object') continue;
    out.push(a);
    if (Array.isArray(a.options)) for (const o of a.options) collectActionsDeep(o?.actions, out);
    if (Array.isArray(a.actions)) collectActionsDeep(a.actions, out);
  }
  return out;
}

// Требование транспорта для карт с обменом, где сторону выбирает игрок:
//  - candidates — соперники, у которых в зоне назначения есть карта, проходящая фильтр обмена;
//    счёт делает движок (executor.swapCandidatesFor) тем же matchesFilter, что и исполнение;
//  - required — кандидатов больше одного, автоподбор движка (executor.swapOpponentCandidates)
//    вернёт undefined, и розыгрыш без явного выбора обязан получить 409, а не «успех без эффекта»;
//  - swapOnly — все действия триггера розыгрыша это swap: при отказе мутаций не было,
//    поэтому вернуть карту в руку безопасно.
export function swapChoiceRequirement(
  state: GameState,
  player: PlayerState,
  card: any,
): { candidates: string[]; required: boolean; swapOnly: boolean } | null {
  const effects = ((card as any)?.effects as any[]) || [];
  let chosenSwap: any | undefined;
  let actionCount = 0;
  let swapCount = 0;
  for (const ef of effects) {
    if (ef?.trigger !== 'on_play' && ef?.trigger !== 'immediate') continue;
    const all = collectActionsDeep(Array.isArray(ef.actions) ? ef.actions : []);
    for (const a of all) {
      actionCount++;
      if (String(a.kind) !== 'swap') continue;
      swapCount++;
      const dp = String((a as any).destination_player ?? 'self');
      if (!chosenSwap && CHOSEN_PLAYER_TOKENS.includes(dp)) chosenSwap = a;
    }
  }
  if (!chosenSwap) return null;
  // BUG-SWAP-05-follow-up (07.11.2026): кандидатов считает движок тем же matchesFilter, что и
  // автоподбор в executor.swapOpponentCandidates. Своё «зона не пуста» здесь давало окно выбора
  // на соперника без подходящих карт: выбор проходил guard, исполнитель отказывал, транспорт
  // отдавал 409 в уже открытое окно.
  const candidates = swapCandidatesFor(state, player.id, chosenSwap);
  return { candidates, required: candidates.length > 1, swapOnly: actionCount > 0 && actionCount === swapCount };
}
// Helper: detect if a unicorn has any on_play/immediate effects (to allow Hypnorog reaction window)
export function hasUnicornOnPlayEffect(card: any): boolean {
  if (!card) return false;
  const t = String(card.type || '');
  const isUni = isUnicornCard(t);
  if (!isUni) return false;
  const effects = (card?.effects as any[]) || [];
  return effects.some((ef: any) => (ef.trigger === 'on_play' || ef.trigger === 'immediate') && Array.isArray(ef.actions));
}

// Единая точка закрытия окна: pending снимается вместе со своим таймером,
// иначе висящий setTimeout держит процесс (Jest did not exit).
export function closePending(entry: any, transaction?: GameTransactionContext) {
  const target = transaction?.entry ?? entry;
  if (!target) return;
  if (transaction) cancelPendingResolution(transaction.gameId, transaction);
  else if (target.pendingTimeout) {
    try { clearTimeout(target.pendingTimeout); } catch {}
    target.pendingTimeout = null;
  }
  target.pending = null as any;
}

// Открывает следующую отложенную реакцию только после закрытия текущего окна.
function openNextQueuedReaction(gameId: string, transaction?: GameTransactionContext): void {
  const entry = transaction?.entry ?? games.get(gameId);
  if (!entry || entry.pending || !entry.pendingQueue?.length) return;
  const next = entry.pendingQueue.shift()!;
  entry.pending = { kind: 'trigger_effect', ...next, expiresAt: Date.now() + 5000 } as any;
  if (transaction) schedulePendingResolution(gameId, 5000, transaction);
  else schedulePendingResolution(gameId, 5000);
}

// Возобновляет только сериализуемую V1-цепочку play/effect/action/draw в ручном resolve.
async function resumeEffectDrawContinuation(gameId: string, transaction: GameTransactionContext): Promise<void> {
  const entry = transaction.entry;
  if (entry.pending || entry.pendingQueue?.length || !entry.continuation) return;
  const continuation = parseEnvelope(JSON.stringify(entry.continuation)) as Continuation;
  if (continuation.frames.length < 4 || continuation.frames.length % 4 !== 0) throw new Error('Unsupported effect-draw continuation stack');
  const prefix = continuation.frames.slice(0, -4);
  const [play, effectFrame, actionFrame, drawFrame] = continuation.frames.slice(-4);
  if (play.kind !== 'play' || effectFrame.kind !== 'effect' || actionFrame.kind !== 'action' || drawFrame.kind !== 'draw'
    || play.cardId !== effectFrame.sourceId || effectFrame.sourceId !== actionFrame.sourceId
    || effectFrame.effectIndex !== drawFrame.effectIndex || actionFrame.actionIndex !== drawFrame.actionIndex) {
    throw new Error('Invalid effect-draw continuation stack');
  }
  const actor = entry.state.players.find(player => player.id === play.playerId);
  const card = entry.state.cards[play.cardId] as any;
  const effects = (card?.effects || []) as any[];
  if (!actor || !effects[effectFrame.effectIndex]) throw new Error('Effect-draw continuation source is unavailable');
  const { ctx } = ctxFor(gameId, transaction)!;
  const saved = actionFrame.resumeState as any;
  ctx.selectedTargets = saved?.selectedTargets || {};
  ctx.selectedPlayers = saved?.selectedPlayers || {};
  ctx.preventEffects = saved?.preventEffects || {};
  ctx.ignoreTargets = saved?.ignoreTargets || {};
  ctx.resumeFrames = { effect: effectFrame, action: actionFrame, draw: drawFrame };
  (ctx as any).continuationPrefix = prefix;
  ctx.playFrame = play;
  await resolveEffect(ctx, actor, play.cardId, effects[effectFrame.effectIndex]);
  if (ctx.suspended) return;
  ctx.resumeFrames = undefined;
  if (play.stage === 'trigger_effect') {
    if (prefix.length) {
      entry.continuation = { version: 1, frames: prefix } as any;
      await resumeEffectDrawContinuation(gameId, transaction);
    } else {
      delete (entry as any).continuation;
    }
    return;
  }
  for (let effectIndex = effectFrame.effectIndex + 1; effectIndex < effects.length; effectIndex += 1) {
    const effect = effects[effectIndex];
    if (effect?.trigger !== 'on_play' && effect?.trigger !== 'immediate') continue;
    ctx.playFrame = { ...play, cursor: effectIndex };
    await resolveEffect(ctx, actor, play.cardId, effect);
    if (ctx.suspended) return;
  }
  if (card.type === 'magic' || card.type === 'instant') {
    entry.state.discard ||= [];
    if (!entry.state.discard.includes(play.cardId)) entry.state.discard.push(play.cardId);
    const owner = entry.state.players.find(player => player.id === play.playerId);
    if (owner && !owner.discard.includes(play.cardId)) owner.discard.push(play.cardId);
  }
  const triggers: Trigger[] = ['on_opponent_play'];
  if (isUnicornCard(card.type)) triggers.push('on_opponent_plays_unicorn');
  if (card.type === 'upgrade' || card.type === 'downgrade') triggers.push('on_opponent_plays_upgrade_downgrade');
  if (card.type === 'magic') triggers.push('on_opponent_plays_spell');
  if (card.type === 'instant' && String(card.instant_subtype || '') === 'neigh') triggers.push('on_opponent_plays_neigh');
  for (const trigger of triggers) await dispatchTrigger(ctx, actor.id, trigger, play.cardId);
  actor.action_points = Math.max(0, (actor.action_points || 0) - 1);
  entry.logs.push({ t: Date.now(), type: 'play', playerId: actor.id, details: { cardId: play.cardId, name: card.name, via: 'performPlayNow' } });
  const winner = checkWin(entry.state);
  if (winner && !(entry.state as any).winnerId) (entry.state as any).winnerId = winner;
  if (prefix.length) {
    entry.continuation = { version: 1, frames: prefix } as any;
    await resumeEffectDrawContinuation(gameId, transaction);
  } else {
    delete (entry as any).continuation;
  }
}

// Продолжаем официальный добор только после закрытия всех окон реакций.
async function resumeDeferredDraw(gameId: string, transaction?: GameTransactionContext): Promise<void> {
  const entry = transaction?.entry ?? games.get(gameId);
  const deferred = (entry as any)?.deferredDraw;
  if (!entry || !deferred || entry.pending || entry.pendingQueue?.length) return;
  if (deferred.canceled) {
    delete (entry as any).deferredDraw;
    entry.state.turn.has_drawn = true;
    entry.state.turn.phase = 'action' as any;
    entry.logs.push({ t: Date.now(), type: 'draw', playerId: deferred.playerId, details: { mode: 'official', qty: 0, via: deferred.via, canceled: true } });
    return;
  }
  const result = await drawCard(gameId, deferred.playerId, { via: deferred.via }, transaction);
  if (result.ok) delete (entry as any).deferredDraw;
}

async function resolveTimedOutTriggerEffect(gameId: string, pendingId: string): Promise<void> {
  await runGameTransaction(gameId, async (_working, transaction) => {
    const entry = transaction.entry;
    const pending = entry.pending as any;
    if (!pending || pending.kind !== 'trigger_effect' || pending.pendingId !== pendingId || pending.status !== 'resolving') return;

    if ((pending.cancelLevel || 0) > 0) {
      entry.logs.push({ t: Date.now(), type: 'react', playerId: pending.lastCancelBy, details: { kind: 'cancel', window: 'trigger_effect' } });
    } else if (pending.hypnorog?.cancel) {
      entry.logs.push({ t: Date.now(), type: 'react', playerId: pending.hypnorog.by, details: { kind: 'hypnorog', source: pending.sourceCardId, effectIdx: pending.effectIdx, auto: false } });
    } else if (pending.optional === true) {
      entry.logs.push({ t: Date.now(), type: 'debug', details: { where: 'pendingTimeout.trigger_effect', event: 'optional_declined', sourceCardId: pending.sourceCardId } } as any);
    } else {
      const actor = entry.state.players.find(player => player.id === pending.actorId);
      const card = entry.state.cards[pending.sourceCardId] as any;
      const effect = (card?.effects || [])[pending.effectIdx] as any;
      if (actor && effect && (effect.trigger === 'when_destroyed' || effect.trigger === 'on_play' || effect.trigger === 'on_enter_stable'
        || String(effect.trigger || '').startsWith('on_opponent_'))) {
        const { ctx } = ctxFor(gameId, transaction)!;
        if (pending.intercept?.receiverPlayerId) ctx.selectedPlayers = { [pending.sourceCardId]: pending.intercept.receiverPlayerId } as any;
        if (pending.redirects?.toTargetId) ctx.selectedTargets = { [pending.sourceCardId]: [pending.redirects.toTargetId] } as any;
        if (pending.preventEffects) ctx.preventEffects = pending.preventEffects;
        if (pending.ignoreTargets) ctx.ignoreTargets = pending.ignoreTargets;
        await resolveEffect(ctx, actor, pending.sourceCardId, effect);
      }
    }

    closePending(entry, transaction);
    openNextQueuedReaction(gameId, transaction);
    if (!entry.pending && entry.continuation) await resumeEffectDrawContinuation(gameId, transaction);
    await resumeDeferredDraw(gameId, transaction);
  });
}

// Helper: schedule auto-resolution of a pending play after a timeout; resets existing timer
export function schedulePendingResolution(gameId: string, delayMs: number = 5000, transaction?: GameTransactionContext) {
  const entry = transaction?.entry ?? games.get(gameId);
  if (!entry) return;
  const expiresAt = Date.now() + delayMs;
  if (entry.pending && typeof (entry.pending as any).expiresAt !== 'undefined') {
    (entry.pending as any).expiresAt = expiresAt;
  }
  if (transaction) {
    transaction.stageTimerCancel(committed => clearPendingTimer(committed));
    transaction.stageTimerSchedule(committed => installPendingResolutionTimer(gameId, committed, delayMs, expiresAt));
    return;
  }
  installPendingResolutionTimer(gameId, entry, delayMs, expiresAt);
}

/** Отмена таймера pending с отложенным side effect для транзакционного контекста. */
export function cancelPendingResolution(gameId: string, transaction?: GameTransactionContext): void {
  const entry = transaction?.entry ?? games.get(gameId);
  if (!entry) return;
  if (transaction) {
    transaction.stageTimerCancel(committed => clearPendingTimer(committed));
    return;
  }
  clearPendingTimer(entry);
}

function clearPendingTimer(entry: { pendingTimeout?: any }): void {
  if (!entry.pendingTimeout) return;
  try { clearTimeout(entry.pendingTimeout); } catch {}
  entry.pendingTimeout = null;
}

function installPendingResolutionTimer(gameId: string, entry: any, delayMs: number, expiresAt: number): void {
  clearPendingTimer(entry);
  if (entry.pending && typeof entry.pending.expiresAt !== 'undefined') {
    entry.pending.expiresAt = expiresAt;
  }
  const remainingMs = Math.max(0, expiresAt - Date.now());
  const pending = entry.pending;
  if (!pending) return;
  const handLimitWindow = pending.kind === 'await_choice' && (pending as any).purpose === 'hand_limit';
  // Для legacy-окон без coordinator revision фиксируем базовую ревизию до создания identity.
  entry.revision ??= 0;
  const identity = createPendingIdentity(pending, entry.revision);
  const claim: PendingClaim = { gameId, pendingId: identity.pendingId!, revision: identity.revision! };
  entry.pendingTimeout = setTimeout(async () => {
    if (handLimitWindow) return;
    const result = await claimPending(claim);
    if (!result.claimed) return;
    const e = result.entry;
    const p = e.pending as any;
    if (!p) return;
    if (p.kind === 'trigger_effect') {
      await resolveTimedOutTriggerEffect(gameId, claim.pendingId);
      return;
    }
    // D1b: таймер не исполняет эффект в мёртвой партии. Иначе через 5 с после победы
    // performPlayNow досрочно доводил розыгрыш (destroy снимал юникорна у соперника).
    if (gameOverError(e.state)) {
      e.pending = null as any;
      return;
    }
    if (p.kind === 'await_choice' && p.purpose === 'archangel_prevent') {
      // Замена уничтожения: владелец не ответил за окно — отказ, уничтожение проходит штатно.
      await resolveArchangelWindow(gameId, p, null);
      return;
    }
    if (p.kind === 'await_choice' && p.purpose === 'hand_limit') {
      // BUG-01: лимит руки — выбирает только игрок. Окно не закрываем и карту не берём.
      return;
    }
    if (p.kind === 'await_choice') {
      // Защитник не ответил за 5 с: автоподбор случайной карты из руки (как прежний случайный сброс).
      const chooser = e.state.players.find((pp) => pp.id === p.chooserId);
      const live = ((p.options as string[]) || []).filter((c) => !!chooser && chooser.hand.includes(c));
      if (!chooser || live.length === 0) { e.pending = null as any; return; }
      const pick = live[Math.floor(Math.random() * live.length)];
      finishAwaitChoice(gameId, p, pick, false);
      return;
    }
    if (p.kind === 'play') {
      // Отменено (cancelLevel > 0): обычная отмена отправляет карту в сброс владельца,
      // перемотка — на верх колоды (правило Даниила). Логика общая с resolvePendingNow.
      if ((p.cancelLevel || 0) > 0) {
        resolveCancelledPlay(e.state, p);
        e.pending = null as any;
        return;
      }
      // Otherwise finalize the play now
      const actor = e.state.players.find(pp => pp.id === p.actorId)!;
      const result = await performPlayNow(e as any, actor, gameId, p.cardId);
      // Зачистка только если окно не заменено новым (await_choice открыт внутри эффекта).
      if (result.ok && e.pending === p) {
        e.pending = null as any;
      }
      return;
    }
    if (p.kind === 'turn_start_effect') {
      // Cancel stack check: if canceled by Neigh-like reactions — drop pending
      if ((p.cancelLevel || 0) > 0) {
        e.pending = null as any;
        return;
      }
      // If hypnorog cancel flagged — skip executing the effect
      if (p.hypnorog?.cancel) {
        e.logs.push({ t: Date.now(), type: 'react', playerId: p.hypnorog.by, details: { kind: 'hypnorog', source: p.sourceCardId, effectIdx: p.effectIdx, auto: false } });
        e.pending = null as any;
        return;
      }
      // Otherwise execute the effect for actor
      const actor = e.state.players.find(pp => pp.id === p.actorId)!;
      const ctx: ResolveContext = { state: e.state, bus: e.bus, logs: e.logs } as any;
      if (p.preTargets?.length) {
        (ctx as any).selectedTargets = (ctx as any).selectedTargets || {};
        (ctx as any).selectedTargets[p.sourceCardId] = p.preTargets;
      }
      if (p.preTargetPlayerId) {
        (ctx as any).selectedPlayers = (ctx as any).selectedPlayers || {};
        (ctx as any).selectedPlayers[p.sourceCardId] = p.preTargetPlayerId;
      }
      // Apply intercept receiver override for steal actions during turn_start_effect
      if ((p as any).intercept?.receiverPlayerId) {
        (ctx as any).selectedPlayers = (ctx as any).selectedPlayers || {};
        (ctx as any).selectedPlayers[p.sourceCardId] = (p as any).intercept.receiverPlayerId;
      }
      if ((p as any).preventEffects) {
        (ctx as any).preventEffects = (p as any).preventEffects;
      }
      if ((p as any).ignoreTargets) {
        (ctx as any).ignoreTargets = (p as any).ignoreTargets;
      }
      const card = e.state.cards[p.sourceCardId] as any;
      const eff = (card?.effects || [])[p.effectIdx] as any;
      if (eff && eff.trigger === 'on_turn_start') {
        await resolveEffect(ctx, actor, p.sourceCardId, eff);
      }
      e.pending = null as any;
      return;
    }
    if (p.kind === 'trigger_effect') {
      // Cancel stack check: if canceled by Neigh-like reactions — drop pending
      if ((p.cancelLevel || 0) > 0) {
        e.pending = null as any;
        openNextQueuedReaction(gameId);
        await resumeDeferredDraw(gameId);
        return;
      }
      // If hypnorog cancel flagged — skip executing the effect
      if (p.hypnorog?.cancel) {
        e.logs.push({ t: Date.now(), type: 'react', playerId: p.hypnorog.by, details: { kind: 'hypnorog', source: p.sourceCardId, effectIdx: p.effectIdx, auto: false } });
        e.pending = null as any;
        openNextQueuedReaction(gameId);
        await resumeDeferredDraw(gameId);
        return;
      }
      const actor = e.state.players.find(pp => pp.id === p.actorId)!;
      const ctx: ResolveContext = { state: e.state, bus: e.bus, logs: e.logs } as any;
      // Apply preselected targets/players if any
      if (p.preTargets?.length) {
        (ctx as any).selectedTargets = (ctx as any).selectedTargets || {};
        (ctx as any).selectedTargets[p.sourceCardId] = p.preTargets;
      }
      if (p.preTargetPlayerId) {
        (ctx as any).selectedPlayers = (ctx as any).selectedPlayers || {};
        (ctx as any).selectedPlayers[p.sourceCardId] = p.preTargetPlayerId;
      }
      // Apply overrides from reactions
      if ((p as any).intercept?.receiverPlayerId) {
        (ctx as any).selectedPlayers = (ctx as any).selectedPlayers || {};
        (ctx as any).selectedPlayers[p.sourceCardId] = (p as any).intercept.receiverPlayerId;
      }
      if ((p as any).redirects?.toTargetId) {
        (ctx as any).selectedTargets = (ctx as any).selectedTargets || {};
        (ctx as any).selectedTargets[p.sourceCardId] = [(p as any).redirects.toTargetId];
      }
      if ((p as any).preventEffects) {
        (ctx as any).preventEffects = (p as any).preventEffects;
      }
      if ((p as any).ignoreTargets) {
        (ctx as any).ignoreTargets = (p as any).ignoreTargets;
      }
      const card = e.state.cards[p.sourceCardId] as any;
      const eff = (card?.effects || [])[p.effectIdx] as any;
      // V7-4: optional-реакция (on_opponent_*) по таймауту = отказ без исполнения (нужен confirm владельца)
      if (eff && p.optional === true) {
        e.logs.push({ t: Date.now(), type: 'debug', details: { where: 'pendingTimeout.trigger_effect', event: 'optional_declined', sourceCardId: p.sourceCardId } } as any);
      } else if (eff && (eff.trigger === 'when_destroyed' || eff.trigger === 'on_play' || eff.trigger === 'on_enter_stable'
        || String(eff.trigger || '').startsWith('on_opponent_'))) {
        await resolveEffect(ctx, actor, p.sourceCardId, eff);
      }
      e.pending = null as any;
      openNextQueuedReaction(gameId);
      await resumeDeferredDraw(gameId);
      return;
    }
  }, remainingMs);
}

// Лимит руки объявлен в game/config.ts; здесь реэкспорт ради routes/game.ts (L15).
export { HAND_LIMIT_BASE } from './game/config';
// Оставлено только для совместимости: routes/game.ts импортирует константу (L15).
// Порог победы в checkWin считается через getWinningScore(playerCount), а не отсюда.
export const WIN_UNICORNS_BASE = 7;

// Делегирует канонический классификатор из engine/unicornTypes.ts (массивы групп тоже).
export function matchesCardGroup(card: any, group?: unknown): boolean {
  return cardMatchesGroup(card, group);
}

export function currentHandLimit(state: GameState, player: PlayerState): number {
  // В6-3a/3-C: лимит руки считается в одном месте — engine/handLimit.ts.
  // Своя копия формулы здесь была дублем (та же сумма hand_limit_delta по стойлу).
  return handLimitFor(state, player);
}

export function checkWin(state: GameState): string | null {
  for (const p of state.players) {
    // Blockers: if any card in stable has block_win_any === true, skip win for this player
    let blocked = false;
    let thresholdDelta = 0;
    let blockedTypes: Set<string> | null = null;
    for (const cid of p.stable) {
      const c = state.cards[cid] as any;
      if (!c) continue;
      if (c?.block_win_any) { blocked = true; break; }
      const d = Number(c?.win_threshold_delta || 0);
      if (!Number.isNaN(d)) thresholdDelta += d;
      if (c?.block_win_unicorn_type) {
        const bt = Array.isArray(c.block_win_unicorn_type) ? c.block_win_unicorn_type : [c.block_win_unicorn_type];
        if (!blockedTypes) blockedTypes = new Set<string>();
        for (const t of bt) blockedTypes.add(String(t));
      }
    }
    if (blocked) continue;
    if (blockedTypes && blockedTypes.size > 0) {
      // if player has any unicorn of a blocked type, they cannot win
      const hasBlockedType = p.stable.some((cid) => {
        const c = state.cards[cid] as any;
        if (!c) return false;
        const t = String(c.type || '');
        return blockedTypes!.has(t);
      });
      if (hasBlockedType) continue;
    }
    const unicorns = countUnicornsForWin(state, p);
    // Порог зависит от числа игроков, а не от константы.
    // getWinningScore бросает RangeError вне 2–8, а checkWin исключений не бросает,
    // поэтому состав партии зажимается к границе диапазона.
    const playersCount = Math.min(MAX_PLAYERS, Math.max(MIN_PLAYERS, state.players.length));
    const target = Math.max(1, getWinningScore(playersCount) + thresholdDelta);
    if (unicorns >= target) return p.id;
  }
  // Фоллбек: если никто не достиг порога и колода пуста — лидер по единорогам (единый тайбрейкер)
  // Правило: партия кончается, только когда пусты И колода, И сброс.
  if ((state.deck?.length ?? 0) === 0 && (state.discard?.length ?? 0) === 0) return leaderByUnicorns(state);

  return null;
}

export function ctxFor(id: string, transaction?: GameTransactionContext): { ctx: ResolveContext; current: PlayerState } | undefined {
  const live = games.get(id);
  if (!live) return undefined;
  const g = transaction?.entry ?? live;
  const current = g.state.players.find((p) => p.id === g.state.turn.currentPlayerId)!;
  const ctx: ResolveContext = {
    state: g.state,
    bus: g.bus,
    entry: g,
    suspendContinuation: (stack: Continuation) => {
      const prefix = (ctx as any).continuationPrefix as Continuation['frames'] | undefined;
      const combined = prefix?.length ? { version: 1 as const, frames: [...prefix, ...stack.frames] } : stack;
      g.continuation = parseEnvelope(JSON.stringify(combined)) as any;
    },
    // журнал партии: события движка без своего канала (решафлу сброса) пишутся сюда
    logs: g.logs,
  } as any;
  (ctx as any).stagePublish = (effect: (committed: GameEntry) => void): void => {
    if (!transaction) throw new Error('Publication staging requires a game transaction');
    transaction.stagePublish(effect);
  };
  // Прокидываем колбэк для инициирования окна реакций триггеров
  (ctx as any).requestReactionWindow = (params: { trigger: 'when_destroyed' | 'when_enters' | 'on_opponent_play' | 'on_opponent_plays_neigh' | 'on_opponent_plays_spell' | 'on_opponent_plays_unicorn' | 'on_opponent_plays_upgrade_downgrade' | 'on_opponent_pull_baby' | 'on_opponent_sacrifices' | 'on_opponent_unicorn_effect' | 'on_opponent_would_draw'; actorId: string; sourceCardId: string; effectIdx: number; uncounterable?: boolean; allow_intercept?: boolean; optional?: boolean; }) => {
    const entry = g;
    if (!entry) return;
    // Разрешаем заменять окно 'play' на окно триггера во время авто-резолва эффекта,
    // чтобы триггерные окна (when_destroyed/when_enters) могли открываться корректно.
    if (entry.pending && (entry.pending as any).kind && ((entry.pending as any).kind !== 'play' || params.trigger === 'on_opponent_plays_neigh')) {
      if (params.trigger.startsWith('on_opponent_')) {
        (entry.pendingQueue ||= []).push({ ...params });
      }
      return;
    }
    const base: any = {
      kind: 'trigger_effect',
      trigger: params.trigger,
      actorId: params.actorId,
      sourceCardId: params.sourceCardId,
      effectIdx: params.effectIdx,
      uncounterable: !!params.uncounterable,
      allow_intercept: !!params.allow_intercept,
      // V7-4: optional-реакция — автоисполнения нет, нужен confirm владельца через resolvePending
      optional: !!params.optional,
      expiresAt: Date.now() + 5000,
    };
    // Переносим prevent/ignore из существующего pending (если окно открывается поверх play/другого окна)
    try {
      const prev: any = (entry as any).pending;
      if (prev && typeof prev === 'object') {
        if (prev.preventEffects) (base as any).preventEffects = prev.preventEffects;
        if (prev.ignoreTargets) (base as any).ignoreTargets = prev.ignoreTargets;
      }
    } catch {}
    // Также переносим prevent/ignore из текущего контекста, если executor их уже поставил
    try {
      const c: any = ctx as any;
      if (c && typeof c === 'object') {
        if (c.preventEffects) (base as any).preventEffects = (base as any).preventEffects || c.preventEffects;
        if (c.ignoreTargets) (base as any).ignoreTargets = (base as any).ignoreTargets || c.ignoreTargets;
      }
    } catch {}
    // Диагностическое логирование переноса prevent/ignore при открытии окна триггера
    try {
      entry.logs.push({
        t: Date.now(),
        type: 'debug',
        details: {
          where: 'requestReactionWindow',
          trigger: params.trigger,
          actorId: params.actorId,
          sourceCardId: params.sourceCardId,
          effectIdx: params.effectIdx,
          preventEffects: (base as any).preventEffects || null,
          ignoreTargets: (base as any).ignoreTargets || null,
        }
      });
    } catch {}
    entry.pending = base as any;
    try {
      const io: any = (require('express') as any) && (require('express') as any) // noop to satisfy bundlers
      ;
      const appLike: any = (global as any).appRef; // not available here; we will emit via req handlers on changes
    } catch {}
    if (transaction) schedulePendingResolution(id, 5000, transaction);
    else schedulePendingResolution(id, 5000);
  };
  // Окно выбора защитника (force_discard, Puppetmaster). Открываем, если нет другого окна, кроме play
  // (play перекрываем, как и requestReactionWindow). Иначе false — движок сбросит карту сам.
  (ctx as any).requestChoice = (params: { actorId: string; chooserId: string; sourceCardId: string | null; options: string[]; remaining: number; done: string[]; purpose?: string }): boolean => {
    const entry = g;
    if (!entry) return false;
    if (entry.pending && (entry.pending as any).kind !== 'play') return false;
    entry.pending = {
      kind: 'await_choice',
      actorId: params.actorId,
      chooserId: params.chooserId,
      sourceCardId: params.sourceCardId,
      options: params.options,
      remaining: params.remaining,
      done: params.done,
      purpose: params.purpose,
      deferred: (params as any).deferred,
      expiresAt: Date.now() + 5000,
    } as any;
    entry.logs.push({ t: Date.now(), type: 'debug', details: { where: 'requestChoice', event: 'await_choice', chooserId: params.chooserId, options: params.options, remaining: params.remaining } } as any);
    if (transaction) schedulePendingResolution(id, 5000, transaction);
    else schedulePendingResolution(id, 5000);
    return true;
  };
  return { ctx, current };
}

export async function performPlayNow(entry: { state: GameState; bus: EventBus; logs: any[]; pending?: any }, player: PlayerState, gameId: string, cardId: string, transaction?: GameTransactionContext) {
  const { state } = entry;
  if (isPlaytestMvpState(state)) {
    const card = state.cards[cardId] as any;
    if (!isPlaytestMvpBasicCard(card)) return { ok: false, error: 'Card is not available in playtest MVP' } as const;
    if (state.turn.currentPlayerId !== player.id || player.id !== state.flow?.activePlayerId) {
      return { ok: false, error: 'Not the active player' } as const;
    }
    if (state.turn.phase !== 'action' || state.flow?.stage !== 'active_turn') {
      return { ok: false, error: 'Not in action phase' } as const;
    }
    if (!state.turn.has_drawn) return { ok: false, error: 'Official draw is required before playing' } as const;
    if (entry.pending) return { ok: false, error: 'Another action pending' } as const;
    if ((player.action_points || 0) <= 0) return { ok: false, error: 'No action points' } as const;
    const idx = player.hand.indexOf(cardId);
    if (idx < 0) return { ok: false, error: 'Card not in hand' } as const;
    transitionGameFlow(state, 'card_play_started', player.id);
    transitionGameFlow(state, 'effect_resolution_started', player.id);
    const program = PLAYTEST_MVP_EFFECTS[String(card.type)] || [];
    const operationId = state.flow!.operationId;
    for (let step = 0; step < program.length; step += 1) {
      // The effect instruction is explicitly data-shaped and its cursor is single-use.
      const instruction = program[step];
      if (instruction.kind === 'move_card') {
        if (instruction.from !== 'hand' || instruction.to !== 'stable' || instruction.owner !== 'active_player'
          || player.hand.indexOf(cardId) < 0) {
          return { ok: false, error: 'Invalid playtest MVP effect step' } as const;
        }
        player.hand.splice(player.hand.indexOf(cardId), 1);
        player.stable.push(cardId);
      } else if (instruction.kind === 'check_win') {
        const winner = checkWin(state);
        if (winner && !(state as any).winnerId) (state as any).winnerId = winner;
        if (winner) {
          advanceGameFlowStep(state, operationId, step);
          player.action_points = Math.max(0, (player.action_points || 0) - 1);
          entry.logs.push({ t: Date.now(), type: 'play', playerId: player.id, details: { cardId, name: card.name, via: 'playtest_mvp' } });
          state.flow!.resolvedOperationIds.push(operationId);
          state.flow!.step = null;
          transitionGameFlow(state, 'game_finished');
          break;
        }
      }
      advanceGameFlowStep(state, operationId, step);
    }
    if ((state.flow?.stage as string | undefined) !== 'finished') {
      transitionGameFlow(state, 'effect_resolution_completed', player.id);
      player.action_points = Math.max(0, (player.action_points || 0) - 1);
      entry.logs.push({ t: Date.now(), type: 'play', playerId: player.id, details: { cardId, name: card.name, via: 'playtest_mvp' } });
      transitionGameFlow(state, 'card_play_completed', player.id);
    }
    return { ok: true } as const;
  }
  // Б1: фаза ДЕЙСТВИЙ пропущена в этом ходу (Нянярог). Проверка стоит ДО изъятия карты
  // из руки и закрывает ВСЕ входы: playCard, REST playWithTargets и колбэк таймера окна.
  {
    const skipPlayNow = (state.turn as any).skippedPhases as string[] | undefined;
    if (Array.isArray(skipPlayNow) && skipPlayNow.includes('play')) {
      return { ok: false, error: 'Вы не можете разыгрывать карты в этом ходу' } as const;
    }
  }
  const idx = player.hand.indexOf(cardId);
  if (idx === -1) return { ok: false, error: 'Card not in hand' } as const;
  // Temporarily remove from hand for play (but do not add to stable until costs paid)
  player.hand.splice(idx, 1);
  const card = state.cards[cardId];
  // ВАЖНО: использовать ctxFor(gameId), чтобы в контекст была инъектирована
  // requestReactionWindow. Иначе триггеры (например, when_destroyed) не откроют pending окно.
  const base = ctxFor(gameId, transaction)!;
  // Inject reaction overrides from pending window (redirect target / intercept steal) and prefilled choices
  const pend = (entry as any).pending;
  const preTargets = pend?.prefill?.targets && Array.isArray(pend.prefill.targets) ? { [cardId]: pend.prefill.targets as string[] } : undefined;
  const prePlayers = pend?.prefill?.playerId ? { [cardId]: String(pend.prefill.playerId) } : undefined;
  const redirTargets = pend?.redirects?.toTargetId ? { [cardId]: [String(pend.redirects.toTargetId)] } : undefined;
  const interceptPlayers = pend?.intercept?.receiverPlayerId ? { [cardId]: String(pend.intercept.receiverPlayerId) } : undefined;
  const mergedTargets = redirTargets || preTargets;
  const mergedPlayers = interceptPlayers || prePlayers;
  const pendPrevent = pend?.preventEffects ? (pend.preventEffects as Record<string, boolean>) : undefined;
  const pendIgnore = pend?.ignoreTargets ? (pend.ignoreTargets as Record<string, string[]>) : undefined;
  const ctx: ResolveContext = (mergedTargets || mergedPlayers || pendPrevent || pendIgnore)
    ? ({ ...base.ctx, selectedTargets: mergedTargets, selectedPlayers: mergedPlayers, preventEffects: pendPrevent, ignoreTargets: pendIgnore } as any)
    : base.ctx;
  // Resolve play costs if any
  const costs = (card as any)?.play_requirements?.costs as any[] | undefined;
  if (costs && costs.length) {
    // Предварительная проверка: если требуется выбор целей для discard/sacrifice и он доступен,
    // но явный выбор не предоставлен ни в pending.prefill, ни в контексте, откатываем и просим выбор.
    const need = (costs as any[]).find((a: any) => ['discard','sacrifice'].includes(String(a.kind)));
    if (need) {
      const sel: any = need.targets || {};
      const qty = Number(sel?.quantity?.value ?? 1);
      const zone = String(sel?.zone || (need.kind === 'discard' ? 'hand' : 'stable'));
      const group = sel?.filters?.card_group as string | undefined;
      const srcArr = zone === 'hand' ? player.hand : zone === 'stable' ? player.stable : [];
      const candidates: string[] = [];
      for (const id of srcArr) {
        const c = state.cards[id] as any;
        if (matchesCardGroup(c, group)) candidates.push(id);
      }
      const chosen = (ctx as any).selectedTargets && (ctx as any).selectedTargets[cardId];
      const chosenArr = Array.isArray(chosen) ? chosen : [];
      if (candidates.length >= qty && chosenArr.length < qty) {
        // Вернуть карту в руку и сообщить о необходимости выбора
        player.hand.push(cardId);
        return { ok: false, error: 'Targets required for cost' } as const;
      }
    }
    // Установить currentSourceId, чтобы executor смог прочитать selectedTargets для стоимостей
    (ctx as any).currentSourceId = cardId;
    const ok = await resolveActions(ctx as any, player, costs as any);
    (ctx as any).currentSourceId = undefined;
    if (!ok) {
      player.hand.push(cardId);
      return { ok: false, error: 'Cannot pay costs' } as const;
    }
  }
  // Before placing/effects: if no selectedTargets provided and card has a destroy action, auto-pick first valid target
  const effectsAuto = ((card as any)?.effects as any[]) || [];
  if (!mergedTargets) {
    const eff = effectsAuto.find((ef: any) => (ef.trigger === 'on_play' || ef.trigger === 'immediate') && Array.isArray(ef.actions) && ef.actions.some((a: any) => a.kind === 'destroy')) as any;
    if (eff) {
      const action = eff.actions.find((a: any) => a.kind === 'destroy') as any;
      const sel = action?.targets || action?.target || {};
      const qty = Number(sel?.quantity?.value ?? 1);
      const scope = String(sel?.scope || 'opponent');
      const zone = String(sel?.zone || 'stable');
      const group = sel?.filters?.card_group as string | undefined;
      // scope 'any' = любой игрок: в каталоге v2 так размечены sacrifice/destroy по всем стойлам.
      const owners = scope === 'self' ? [player] : scope === 'opponent' ? entry.state.players.filter((p) => p.id !== player.id) : entry.state.players.slice();
      const zoneGetter = (p: any): string[] => zone === 'stable' ? p.stable : zone === 'hand' ? p.hand : zone === 'discard' ? p.discard : zone === 'nursery' ? p.nursery : zone === 'field' ? p.field : zone === 'deck' ? (entry.state.deck || []) : [];
      const options: string[] = [];
      for (const own of owners) {
        for (const id of zoneGetter(own)) {
          const c = entry.state.cards[id] as any;
          if (matchesCardGroup(c, group)) options.push(id);
          if (options.length >= qty) break;
        }
        if (options.length >= qty) break;
      }
      if (options.length >= qty) {
        const pick = options.slice(0, qty);
        (base.ctx as any).selectedTargets = { [cardId]: pick };
      }
    }
  }
  // Recompute ctx considering possible auto-targets
  const ctxFinal: ResolveContext = (function() {
    // Merge again with potential autoselection added to base.ctx.selectedTargets
    const baseSelTargets = (base.ctx as any).selectedTargets ? (base.ctx as any).selectedTargets : undefined;
    const st = mergedTargets || baseSelTargets;
    const sp = mergedPlayers;
    // Keep prevent/ignore from pending as well
    const pp = pendPrevent;
    const ig = pendIgnore;
    return (st || sp || pp || ig) ? ({ ...(base.ctx as any), selectedTargets: st, selectedPlayers: sp, preventEffects: pp, ignoreTargets: ig } as any) : base.ctx;
  })();
  // Place by type (mirror /playWithTargets semantics)
  const ctype = (card as any)?.type as string;
  if (ctype === 'magic' || ctype === 'instant') {
    // Do not put into stable; resolve effects first, then send to shared discard
  } else if (ctype === 'upgrade' || ctype === 'downgrade') {
    // Attach to selected player's stable if provided via selectedPlayers override
    let owner: PlayerState = player;
    const sourceId = cardId;
    const sel = (sourceId && (ctxFinal as any).selectedPlayers && (ctxFinal as any).selectedPlayers[sourceId]) as string | string[] | undefined;
    const pid = Array.isArray(sel) ? sel[0] : sel;
    if (pid) {
      const o = entry.state.players.find(p => p.id === pid);
      if (o) owner = o;
    }
    owner.stable.push(cardId);
  } else {
    player.stable.push(cardId);
  }
  // Trigger on_play/immediate effects unless Hypnorog canceled them during pending
  const pLocalExec = (entry as any).pending;
  (ctxFinal as any).playFrame = { kind: 'play', playerId: player.id, cardId, stage: 'effects', cursor: 0 };
  const hypnoCanceledExec = !!(pLocalExec && pLocalExec.kind === 'play' && pLocalExec.cardId === cardId && pLocalExec.hypnorog && pLocalExec.hypnorog.cancel);
  if (!hypnoCanceledExec) {
    const effects = (card?.effects as any as Effect[]) || [];
    for (let effectIndex = 0; effectIndex < effects.length; effectIndex += 1) {
      const ef = effects[effectIndex];
      if ((ef as any).trigger === 'on_play' || (ef as any).trigger === 'immediate') {
        (ctxFinal as any).playFrame = { kind: 'play', playerId: player.id, cardId, stage: 'effects', cursor: effectIndex };
        await resolveEffect(ctxFinal as any, player, cardId, ef);
        if ((ctxFinal as any).suspended) return { ok: true } as const;
      }
    }
  }
  // Вход в стойло: эффект входа исполняется из данных (effects.on_enter_stable). on_play уже отработан выше.
  if (!hypnoCanceledExec && ctype !== 'magic' && ctype !== 'instant') {
    await triggerEnterEffectsFor(ctxFinal as any, player, cardId, { skipGenericLoop: true });
  }
  // After resolving, handle magic/instant to shared discard
  if (ctype === 'magic' || ctype === 'instant') {
    if (!entry.state.discard) (entry.state as any).discard = [];
    entry.state.discard!.push(cardId);
  }
  // V7-4: реактивные триггеры оппонентов (on_opponent_*). События выводятся из ТИПА разыгранной карты,
  // не из имени. Окно розыгрыша к этому моменту разрешено — освобождаем pending,
  // чтобы ctx.requestReactionWindow смог открыть новое окно реакции.
  {
    const pendNow = (entry as any).pending;
    if (pendNow && pendNow.kind === 'play' && pendNow.cardId === cardId) (entry as any).pending = null;
    if (!hypnoCanceledExec) {
      const evs: Trigger[] = ['on_opponent_play'];
      if (isUnicornCard(card?.type)) evs.push('on_opponent_plays_unicorn');
      const playedType = String(ctype || '');
      if (playedType === 'upgrade' || playedType === 'downgrade') evs.push('on_opponent_plays_upgrade_downgrade');
      if (playedType === 'magic') evs.push('on_opponent_plays_spell');
      if (playedType === 'instant' && String((card as any)?.instant_subtype || '') === 'neigh') evs.push('on_opponent_plays_neigh');
      for (const ev of evs) {
        await dispatchTrigger(ctxFinal as any, player.id, ev, cardId);
      }
    }
  }
  // Spend action point
  player.action_points = Math.max(0, (player.action_points || 0) - 1);
  entry.logs.push({ t: Date.now(), type: 'play', playerId: player.id, details: { cardId, name: (state.cards as any)[cardId]?.name, via: 'performPlayNow' } });
  // Win check
  const winner = checkWin(state);
  // Победитель уже объявлен — не перезаписываем (winnerId = защёлка)
  if (winner && !(state as any).winnerId) (state as any).winnerId = winner;
  return { ok: true } as const;
}

// ---------- Типизированные ошибки сервиса ----------
// Коды заморожены под docs/socket-contract.md: socket-слой смотрит на code/extra,
// REST-слой — на http/message, поэтому тексты повторяют прежние ответы байт-в-байт.
export type ServiceErrorCode =
  | 'GAME_NOT_FOUND'
  | 'BAD_REQUEST'
  | 'NOT_YOUR_TURN'
  | 'CARD_NOT_IN_HAND'
  | 'NO_ACTION_POINTS'
  | 'WRONG_PHASE'
  | 'PENDING_ACTION';

export type ServiceError = {
  ok: false;
  code: ServiceErrorCode;
  message: string;
  http: number;
  extra?: any;
};

export type PlayResult =
  | { ok: true; state: GameState; logs: LogEntry[]; pending?: any; openedWindow: boolean }
  | ServiceError;

export type EndTurnResult = { ok: true; state: GameState; logs: LogEntry[]; pending?: any } | ServiceError;

function fail(code: ServiceErrorCode, message: string, http: number, extra?: any): ServiceError {
  return { ok: false, code, message, http, extra };
}

// Партия окончена: winnerId выставлен защёлкой (playCard/endTurn/drawCard/роуты).
// После победы любые действия запрещены, иначе игра продолжается (дефект D1).
// Код берём из замороженного union: новый код не вводим, клиент смотрит extra.gameOver.
function gameOverError(state: any): ServiceError | null {
  const winnerId = (state as any).winnerId;
  if (!winnerId) return null;
  return fail('WRONG_PHASE', 'Game is over', 409, { gameOver: true, winnerId });
}

// Розыгрыш карты. playerId обязателен: REST передаёт state.turn.currentPlayerId,
// socket — игрока, привязанного к socket.id. Чужой ход отсекается NOT_YOUR_TURN.
export async function playCard(
  gameId: string,
  playerId: string,
  cardIdRaw: string,
  opts?: { targets?: string[]; targetPlayerId?: string; chosenCostTargets?: string[] },
  transaction?: GameTransactionContext
): Promise<PlayResult> {
  const entry = transaction?.entry ?? games.get(gameId);
  if (!entry) return fail('GAME_NOT_FOUND', 'Game not found', 404);
  const { state } = entry;
  // D1: после победы партия окончена — действия запрещены до любых мутаций
  {
    const over = gameOverError(state);
    if (over) return over;
  }
  const current = state.players.find((p) => p.id === state.turn.currentPlayerId)!;
  if (playerId && playerId !== current.id) {
    return fail('NOT_YOUR_TURN', 'Not your turn', 400);
  }
  const player = current;
  const cardId = String(cardIdRaw || '');
  if (isPlaytestMvpState(state) && playerId !== current.id) {
    return fail('NOT_YOUR_TURN', 'Not your turn', 400);
  }

  // Фаза действия и очки действия
  if (state.turn.phase !== 'action') return fail('WRONG_PHASE', 'Not in action phase', 400);
  // Б1: фаза ДЕЙСТВИЙ пропущена в этом ходу (Нянярог) - карты не разыгрываются, мутаций нет
  {
    const skippedPlay = (state.turn as any).skippedPhases as string[] | undefined;
    if (Array.isArray(skippedPlay) && skippedPlay.includes('play')) {
      return fail('BAD_REQUEST', 'Вы не можете разыгрывать карты в этом ходу', 400);
    }
  }
  if (player.action_points <= 0) return fail('NO_ACTION_POINTS', 'No action points', 400);
  if (isPlaytestMvpState(state) && !state.turn.has_drawn) {
    return fail('WRONG_PHASE', 'Complete the official draw before playing a card', 409);
  }
  const idx = player.hand.indexOf(cardId);
  if (idx === -1) return fail('CARD_NOT_IN_HAND', 'Card not in hand', 400);
  const card = state.cards[cardId];
  if (isPlaytestMvpState(state) && !isPlaytestMvpBasicCard(card)) {
    return fail('BAD_REQUEST', 'Card is not available in playtest MVP', 400);
  }
  if (isPlaytestMvpState(state) && (entry.pending || state.flow?.stage !== 'active_turn' || state.flow.activePlayerId !== player.id)) {
    return fail('PENDING_ACTION', 'Game is not accepting actions in the current state', 409);
  }
  if (isPlaytestMvpState(state)) {
    const played = await performPlayNow(entry as any, player, gameId, cardId, transaction);
    if (!played.ok) return fail('BAD_REQUEST', played.error, 400);
    return { ok: true, state, logs: entry.logs, pending: undefined, openedWindow: false };
  }
  // Objection: владелец не может играть Ржание до конца своего хода
  if (player.noNeighUntilEndOfTurn) {
    const cd = state.cards[cardId] as any;
    if (cd && cd.type === 'instant' && (cd.instant_subtype === 'neigh' || cd.instant_subtype === 'super_neigh')) {
      return fail('BAD_REQUEST', 'Objection: Neigh is blocked for you until end of turn', 400);
    }
  }

  // Карты с destroy/steal/sacrifice требуют явной цели
  // `card` was read before validation above; no state mutation occurs before this point.
  // Регистрируем безусловные эффекты источников, находящихся в стойлах.
  updateStableEffects(state);
  if (isPlayPrevented(state, player, card)) return fail('BAD_REQUEST', 'Card play is blocked by a stable effect', 400);
  const effects = ((card as any)?.effects as any[]) || [];
  const needsTargetEffect = effects.find(
    (ef) => (ef.trigger === 'on_play' || ef.trigger === 'immediate') && Array.isArray(ef.actions) && ef.actions.some((a: any) => ['destroy', 'steal', 'sacrifice'].includes(a.kind))
  );
  // DEF-06: цели, переданные в opts, валидируются здесь и уходят в pending.prefill,
  // откуда их читает performPlayNow (L380). 409 needTargets отдаём только если цель
  // действительно не передана; цель вне списка кандидатов — 400 без мутаций состояния.
  // Задача 2: upgrade/downgrade обязаны иметь явную цель. Раньше карта молча уходила
  // в стойло актора. Проверка стоит ДО списания стоимости и ДО снятия карты с руки,
  // поэтому отказ не мутирует состояние: карта на месте, очко действия не тратится.
  const ctypeEarly = (card as any)?.type as string;
  let attachTargetPlayer: string | undefined;
  if (ctypeEarly === 'upgrade' || ctypeEarly === 'downgrade') {
    const raw = opts?.targetPlayerId ? String(opts.targetPlayerId) : undefined;
    if (!raw) {
      // downgrade обязан иметь явную цель (решение Даниила 30.10.2026): без неё 409,
      // окно выбора игрока. upgrade без явной цели по-прежнему ложится в своё стойло —
      // это зафиксированное поведение (reactions.test.ts «upgrade via /play attaches to self»,
      // gemini_unicorn.test.ts), менять его без отдельного решения нельзя.
      if (ctypeEarly === 'downgrade') {
        return fail('BAD_REQUEST', 'Target player required for downgrade', 409, {
          needTargetPlayer: true,
          kind: ctypeEarly,
          options: { players: state.players.map((p) => p.id) },
        });
      }
      attachTargetPlayer = player.id;
    } else {
      const owner = state.players.find((p) => p.id === raw);
      if (!owner) {
        return fail('BAD_REQUEST', 'Invalid target player', 400, {
          invalid: raw,
          kind: ctypeEarly,
          options: { players: state.players.map((p) => p.id) },
        });
      }
      attachTargetPlayer = owner.id;
    }
  }
  let prefillTargets: string[] | undefined;
  let prefillPlayer: string | undefined;
  if (needsTargetEffect) {
    const action = (needsTargetEffect as any).actions.find((a: any) => ['destroy', 'steal', 'sacrifice'].includes(a.kind));
    const kind = String(action.kind);
    const sel = action?.targets || action?.target || action?.from || {};
    const scope = String(sel?.scope || 'opponent');
    const zone = String(sel?.zone || 'stable');
    const group = sel?.filters?.card_group as string | undefined;
    let owners = [] as typeof state.players;
    switch (scope) {
      case 'self': owners = [player]; break;
      case 'opponent': owners = state.players.filter(p => p.id !== player.id); break;
      case 'any_player':
      case 'all_players':
      case 'any': owners = state.players.slice(); break;
      default: owners = [player]; break;
    }
    const zoneGetter = (p: any): string[] => zone === 'stable' ? p.stable : zone === 'hand' ? p.hand : zone === 'discard' ? p.discard : zone === 'nursery' ? p.nursery : zone === 'field' ? p.field : zone === 'deck' ? (state.deck || []) : [];
    const candidates: string[] = [];
    for (const p of owners) {
      const arr = zoneGetter(p);
      for (const id of arr) {
        const c = state.cards[id] as any;
        if (matchesCardGroup(c, group)) candidates.push(id);
      }
    }
    // target_player:'all' — карта задаёт «каждый игрок», выбирать нечего: берём всех кандидатов.
    // Иначе игрок получал 409 на карту, цель которой задана самой картой (md 36 Reset Button).
    const tpRaw = String((action as any)?.target_player || '').toLowerCase();
    const allPlayersTarget = tpRaw === 'all' || tpRaw === 'each' || tpRaw === 'every';
    let requested = Array.isArray(opts?.targets) ? (opts!.targets as string[]).map((t) => String(t)) : [];
    if (requested.length === 0 && allPlayersTarget) requested = candidates.slice();
    if (requested.length === 0) {
      // Цель не передана и карта её не задаёт — просим выбрать, состояние не меняем
      return fail('BAD_REQUEST', 'Targets required', 409, { needTargets: true, kind, options: { targets: candidates } });
    }
    const invalid = requested.filter((tid) => !candidates.includes(tid));
    if (invalid.length > 0) {
      // Цель вне списка кандидатов — отказ без мутаций состояния
      return fail('BAD_REQUEST', 'Invalid target', 400, { invalid, kind, options: { targets: candidates } });
    }
    prefillTargets = requested;
    if (opts?.targetPlayerId) prefillPlayer = String(opts.targetPlayerId);
  }
  // BUG-SWAP-04: карта требует выбора СОПЕРНИКА (destination_player:chosen у действия swap).
  // Проверка стоит ДО изъятия карты из руки и ДО списания очка действия, поэтому отказ не
  // мутирует состояние. Раньше /play отвечал 200, карта уходила в сброс, обмена не было.
  const swapReq = swapChoiceRequirement(state, player, card);
  let swapChosen: string | undefined;
  if (swapReq) {
    if (swapReq.candidates.length === 0) {
      // BUG-SWAP-05: обменять нечего ни с кем — отказ терминальный. options.players здесь
      // отдавать нельзя: в список попадали соперники с пустой зоной обмена, клиент открывал
      // окно выбора, а повторный /play с таким targetPlayerId падал в 400. needTargets тоже
      // не ставим — иначе UI снова предложит выбор. Карта в руке, очко действия не списано.
      return fail('BAD_REQUEST', 'No opponent can swap cards', 409, { noSwapCandidates: true });
    }
    const selRaw = opts?.targetPlayerId ? String(opts.targetPlayerId) : '';
    if (selRaw) {
      if (!swapReq.candidates.includes(selRaw)) {
        return fail('BAD_REQUEST', 'Invalid target player', 400, {
          invalid: selRaw,
          kind: 'players',
          options: { players: swapReq.candidates },
        });
      }
      swapChosen = selRaw;
    } else if (swapReq.required) {
      // Кандидатов несколько, выбор не передан — окно выбора игрока, состояние не меняем.
      return fail('BAD_REQUEST', 'Opponent target required', 409, {
        needTargets: true,
        kind: 'players',
        options: { players: swapReq.candidates },
      });
    } else {
      // Ровно один подходящий соперник — автоподбор движка сработает и без выбора.
      swapChosen = swapReq.candidates[0];
    }
    // Выбор обязан доехать до исполнения через окно реакции (prefill.playerId).
    if (swapChosen && !prefillPlayer) prefillPlayer = swapChosen;
  }
  // цель upgrade/downgrade тоже уходит в окно реакций, иначе теряется после резолва
  if (attachTargetPlayer && !prefillPlayer) {
    prefillPlayer = attachTargetPlayer;
  }

  // Опасные эффекты и юникорны с on_play/immediate открывают окно реакций
  if (hasDangerousEffect(card) || hasUnicornOnPlayEffect(card)) {
    if (entry.pending) return fail('PENDING_ACTION', 'Another action pending', 400);
    const ceffects = ((card as any)?.effects as any[]) || [];
    const firstOnPlay = ceffects.find((ef: any) => (ef.trigger === 'on_play' || ef.trigger === 'immediate') && Array.isArray(ef.actions));
    const uncounterable = !!(firstOnPlay && (firstOnPlay as any).uncounterable);
    entry.pending = { kind: 'play', actorId: player.id, cardId, uncounterable } as any;
    (entry.pending as any).cancelLevel = 0;
    (entry.pending as any).expiresAt = Date.now() + 5000;
    // DEF-06: явные цели из opts переносим в окно, чтобы после резолва они дошли до effect'а
    if (prefillTargets || prefillPlayer) {
      (entry.pending as any).prefill = {
        ...(prefillTargets ? { targets: prefillTargets } : {}),
        ...(prefillPlayer ? { playerId: prefillPlayer } : {})
      };
    }
    schedulePendingResolution(gameId, 5000, transaction);
    entry.logs.push({ t: Date.now(), type: 'play', playerId: player.id, details: { pending: 'play', cardId, via: 'autoWindow' } });
    return { ok: true, state, logs: entry.logs, pending: entry.pending, openedWindow: true };
  }

  // Временно убираем из руки, в стойло кладём только после оплаты стоимости
  player.hand.splice(idx, 1);
  const { ctx } = ctxFor(gameId, transaction)!;
  // BUG-SWAP-04: на прямом пути (без окна реакции) исполнитель читает выбор игрока из
  // ctx.selectedPlayers[currentSourceId]. Без этой строки swap с выбранным соперником не
  // обменивал руки и молча возвращал false.
  if (swapChosen) {
    (ctx as any).selectedPlayers = { ...(((ctx as any).selectedPlayers as any) || {}), [cardId]: swapChosen };
  }

  // Оплата стоимости карты
  const costs2 = (card as any)?.play_requirements?.costs as any[] | undefined;
  if (costs2 && costs2.length) {
    const need = costs2.find((a: any) => ['discard', 'sacrifice'].includes(String(a.kind)));
    if (need) {
      const sel: any = need.targets || {};
      const qty = Number(sel?.quantity?.value ?? 1);
      const zone = String(sel?.zone || (need.kind === 'discard' ? 'hand' : 'stable'));
      const group = sel?.filters?.card_group as string | undefined;
      const srcArr = zone === 'hand' ? player.hand : zone === 'stable' ? player.stable : [];
      const candidates: string[] = [];
      for (const id of srcArr) {
        const c = state.cards[id] as any;
        if (matchesCardGroup(c, group)) candidates.push(id);
      }
      const chosenRaw = opts?.chosenCostTargets || (ctx as any).selectedTargets?.[cardId] || [];
      // Отбрасываем id, которых нет среди кандидатов: чужой id не должен проходить проверку
      const chosen = (Array.isArray(chosenRaw) ? chosenRaw : []).filter((id: string) => candidates.includes(id));
      if (candidates.length >= qty && chosen.length < qty) {
        // Возвращаем карту в руку и просим выбрать цели стоимости
        player.hand.push(cardId);
        return fail('BAD_REQUEST', 'Targets required', 409, { needTargets: true, kind: String(need.kind), options: { targets: candidates } });
      }
      // Исполнитель читает цели из ctx.selectedTargets[currentSourceId]; без записи fallback берёт карты с конца зоны
      if (chosen.length) {
        if (!(ctx as any).selectedTargets) (ctx as any).selectedTargets = {};
        (ctx as any).selectedTargets[cardId] = chosen.slice(0, qty);
      }
    }
    (ctx as any).currentSourceId = cardId;
    const ok = await resolveActions(ctx, player, costs2 as any);
    (ctx as any).currentSourceId = undefined;
    if (!ok) {
      player.hand.push(cardId);
      return fail('BAD_REQUEST', 'Cannot pay costs', 400);
    }
  }

  // Размещение по типу карты
  const ctype = (card as any)?.type as string;
  if (ctype === 'magic' || ctype === 'instant') {
    // не кладём в стойло
  } else if (ctype === 'upgrade' || ctype === 'downgrade') {
    const owner = attachTargetPlayer ? state.players.find((p) => p.id === attachTargetPlayer) : undefined;
    (owner || player).stable.push(cardId);
  } else {
    player.stable.push(cardId);
  }

  // BUG-SWAP-04 (требование 3): отказ исполнителя на swap не должен стоить игроку карты и
  // очка действия. executor.ts не правим — отказ виден по событию шины action_resolved
  // (resolveEffect L728/L733 шлёт его и на «действие невозможно», и на «исполнение вернуло false»).
  let swapRefused = false;
  const onSwapOutcome = (ev: any) => {
    if (ev && ev.type === 'action_resolved' && ev.action && String(ev.action.kind) === 'swap' && ev.success === false) swapRefused = true;
  };
  (entry.bus as any).on(onSwapOutcome);
  // on_play/immediate, если Hypnorog не отменил эффекты
  const pLocal = entry.pending as any;
  const hypnoCanceled = !!(pLocal && pLocal.kind === 'play' && pLocal.cardId === cardId && pLocal.hypnorog && pLocal.hypnorog.cancel);
  if (!hypnoCanceled) {
    const effects2 = (card?.effects as any as any[]) || [];
    for (const ef of effects2) {
      if ((ef as any).trigger === 'on_play' || (ef as any).trigger === 'immediate') {
        await resolveEffect(ctx, player, cardId, ef);
      }
    }
  }
  // Вход в стойло: эффект входа исполняется из данных (effects.on_enter_stable).
  // on_play отработан выше, поэтому generic-цикл пропускаем. Магия и инстант в стойло не входят.
  if (!hypnoCanceled && ctype !== 'magic' && ctype !== 'instant') {
    await triggerEnterEffectsFor(ctx, player, cardId, { skipGenericLoop: true });
  }
  (entry.bus as any).off(onSwapOutcome);
  // Отказ swap на карте, весь розыгрыш которой состоит из swap: мутаций не было, карта
  // возвращается в руку, очко действия не тратится, клиент получает 409 с окном выбора.
  if (swapRefused && swapReq && swapReq.swapOnly && (ctype === 'magic' || ctype === 'instant')) {
    player.hand.push(cardId);
    return fail('BAD_REQUEST', 'Opponent target required', 409, {
      needTargets: true,
      kind: 'players',
      options: { players: swapReq.candidates },
    });
  }
  // magic/instant уходят в общий сброс — как в performPlayNow, иначе карта аннигилируется
  if (ctype === 'magic' || ctype === 'instant') {
    if (!state.discard) (state as any).discard = [];
    state.discard!.push(cardId);
  }
  // Реакции оппонентов на прямом пути соответствуют пути через окно розыгрыша.
  if (!hypnoCanceled) {
    const events: Trigger[] = ['on_opponent_play'];
    if (isUnicornCard(card?.type)) events.push('on_opponent_plays_unicorn');
    if (ctype === 'upgrade' || ctype === 'downgrade') events.push('on_opponent_plays_upgrade_downgrade');
    if (ctype === 'magic') events.push('on_opponent_plays_spell');
    if (ctype === 'instant' && String((card as any)?.instant_subtype || '') === 'neigh') events.push('on_opponent_plays_neigh');
    for (const event of events) await dispatchTrigger(ctx, player.id, event, cardId);
  }
  // Тратим очко действия
  player.action_points = Math.max(0, (player.action_points || 0) - 1);
  entry.logs.push({ t: Date.now(), type: 'play', playerId: player.id, details: { cardId, name: (state.cards as any)[cardId]?.name } });
  // Проверка победы после розыгрыша
  const winner = checkWin(state);
  // Победитель уже объявлен — не перезаписываем (winnerId = защёлка)
  if (winner && !(state as any).winnerId) (state as any).winnerId = winner;
  // DEF-07 (Аналитик, 31.10.2026): enter-хук (triggerEnterEffectsFor -> ctx.requestChoice)
  // может открыть окно await_choice уже ПОСЛЕ того, как карта разыграна. Транспорты
  // (socket handlers.ts L186-190, REST routes/game.ts L891-897) читают только outcome.pending,
  // поэтому без этой строки окно оставалось на сервере, а клиент получал state_update.
  // openedWindow не меняем: это признак окна, открытого ДО резолва розыгрыша.
  return { ok: true, state, logs: entry.logs, pending: (entry.pending as any) || undefined, openedWindow: false };
}

// Завершение хода. playerId на этом этапе не проверяется — добавим при маппинге socket.id.
export async function endTurn(gameId: string, playerIdRaw?: string, transaction?: GameTransactionContext): Promise<EndTurnResult> {
  const entry = transaction?.entry ?? games.get(gameId);
  if (!entry) return fail('GAME_NOT_FOUND', 'Game not found', 404);
  const { state } = entry;
  // D1: после победы партия окончена — действия запрещены до любых мутаций
  {
    const over = gameOverError(state);
    if (over) return over;
  }
  const current = state.players.find((p) => p.id === state.turn.currentPlayerId)!;
  if (isPlaytestMvpState(state)) {
    const actorId = String(playerIdRaw || '');
    if (!actorId || !state.players.some((player) => player.id === actorId)) return fail('BAD_REQUEST', 'Player not found', 404);
    if (actorId !== state.turn.currentPlayerId) return fail('NOT_YOUR_TURN', 'Not your turn', 400);
    if (!current || current.id !== state.flow?.activePlayerId) return fail('NOT_YOUR_TURN', 'Not your turn', 400);
    if (state.turn.phase !== 'action' || state.flow?.stage !== 'active_turn' || entry.pending) {
      return fail('WRONG_PHASE', 'Cannot end turn in the current game state', 409);
    }
    if (!state.turn.has_drawn) return fail('WRONG_PHASE', 'Complete the official draw before ending the turn', 409);
    const winner = checkWin(state);
    if (winner && !(state as any).winnerId) (state as any).winnerId = winner;
    if (winner) {
      transitionGameFlow(state, 'game_finished');
      entry.logs.push({ t: Date.now(), type: 'end', playerId: current.id, details: { winnerId: winner } });
      return { ok: true, state, logs: entry.logs };
    }
    transitionGameFlow(state, 'turn_passing', actorId);
    const index = state.players.findIndex((player) => player.id === current.id);
    const next = state.players[(index + 1) % state.players.length];
    if (!next) return fail('BAD_REQUEST', 'Next player not found', 400);
    state.turn.currentPlayerId = next.id;
    state.turn.phase = 'begin_turn';
    state.turn.has_drawn = false;
    state.turn.skippedPhases = [];
    next.action_points = 1;
    transitionGameFlow(state, 'turn_passed');
    entry.logs.push({ t: Date.now(), type: 'end', playerId: current.id, details: { nextPlayerId: next.id, ruleset: 'playtest_mvp' } });
    return { ok: true, state, logs: entry.logs };
  }
  // BUG-01: окно самосброса уже открыто — эффекты конца хода повторно не исполняем,
  // иначе on_turn_end сработал бы дважды за один ход. Отдаём то же окно.
  {
    const pend: any = entry.pending;
    if (pend && pend.kind === 'await_choice' && pend.purpose === 'hand_limit') {
      return { ok: true, state, logs: entry.logs, pending: pend };
    }
  }
  const { ctx } = ctxFor(gameId, transaction)!;
  // Эффекты on_turn_end текущего игрока
  let resolved = 0;
  for (const cid of current.stable) {
    const card = state.cards[cid];
    const effects = (card?.effects as any as any[]) || [];
    for (const ef of effects) {
      if ((ef as any).trigger === 'on_turn_end') {
        await resolveEffect(ctx, current, cid, ef);
        resolved++;
      }
    }
  }

  // Лимит руки: ход не передаём, пока рука > лимита. Игрок сам выбирает, что сбросить
  // (правило UU). Авто-сброса нет: открываем окно await_choice purpose 'hand_limit'.
  const limit = currentHandLimit(state, current);
  if (current.hand.length > limit) {
    openHandLimitWindow(gameId, current, limit, transaction);
    return { ok: true, state, logs: entry.logs, pending: entry.pending };
  }
  return finishTurn(gameId, entry, current, resolved, transaction);
}

// Окно самосброса по лимиту руки: сколько живёт окно до повторной проверки (карту не берёт).
const HAND_LIMIT_WINDOW_MS = 5000;

// Окно самосброса по лимиту руки (BUG-01). chooser = актор = текущий игрок.
// Таймер для purpose 'hand_limit' карту не выбирает и окно не закрывает (см. schedulePendingResolution).
function openHandLimitWindow(gameId: string, current: PlayerState, limit: number, transaction?: GameTransactionContext): void {
  const entry = transaction?.entry ?? games.get(gameId);
  if (!entry) return;
  const remaining = current.hand.length - limit;
  entry.pending = {
    kind: 'await_choice',
    purpose: 'hand_limit',
    actorId: current.id,
    chooserId: current.id,
    sourceCardId: null,
    options: current.hand.slice(),
    remaining,
    done: [],
    expiresAt: Date.now() + HAND_LIMIT_WINDOW_MS,
  } as any;
  entry.logs.push({ t: Date.now(), type: 'debug', details: { where: 'endTurn', event: 'await_choice', purpose: 'hand_limit', chooserId: current.id, remaining } } as any);
  // Окно должно быть живым: таймер поднимается, но карту за игрока не выбирает.
  schedulePendingResolution(gameId, HAND_LIMIT_WINDOW_MS, transaction);
}

// Хвост конца хода: победа, снятие флагов, передача хода. Вызывается и из endTurn, и из finishAwaitChoice.
function finishTurn(gameId: string, entry: any, current: PlayerState, resolved: number, transaction?: GameTransactionContext): EndTurnResult {
  const { state } = entry;
  // Победа после эффектов конца хода (до передачи хода)
  const winnerEnd = checkWin(state);
  // Победитель уже объявлен — не перезаписываем (winnerId = защёлка)
  if (winnerEnd && !(state as any).winnerId) (state as any).winnerId = winnerEnd;

  current.noNeighUntilEndOfTurn = false; // Objection: запрет Ржаний снимается в конце хода владельца
  const idx = state.players.findIndex((p: PlayerState) => p.id === state.turn.currentPlayerId);
  const next = state.players[(idx + 1) % state.players.length];
  state.turn.currentPlayerId = next.id;
  state.turn.phase = 'begin_turn';
  next.action_points = 1;
  (state.turn as any).has_drawn = false;
  // Б1: пропуски фаз живут один ход - при передаче хода снимаем
  (state.turn as any).skippedPhases = [];
  entry.logs.push({ t: Date.now(), type: 'end', playerId: current.id, details: { turnEndResolved: resolved } });
  return { ok: true, state, logs: entry.logs };
}

// ---------- Официальный добор ----------
// Единственная реализация добора: REST POST /:id/draw и socket draw_card зовут её же,
// поэтому второй копии логики в роутере и обработчике нет (задача 6b-3c-1).
export type DrawResult = { ok: true; state: GameState; logs: LogEntry[] } | ServiceError;

export async function drawCard(
  gameId: string,
  playerIdRaw: string,
  opts?: { via?: 'rest' | 'socket' },
  transaction?: GameTransactionContext,
): Promise<DrawResult> {
  const entry = transaction?.entry ?? games.get(gameId);
  if (!entry) return fail('GAME_NOT_FOUND', 'Game not found', 404);
  const { state } = entry;
  // D1: после победы партия окончена — действия запрещены до любых мутаций
  {
    const over = gameOverError(state);
    if (over) return over;
  }
  const current = state.players.find((p) => p.id === state.turn.currentPlayerId);
  if (!current) return fail('BAD_REQUEST', 'Current player not found', 400);

  const playerId = String(playerIdRaw || '');
  if (isPlaytestMvpState(state) && playerId !== current.id) {
    return fail('NOT_YOUR_TURN', 'Not your turn', 400);
  }
  // Чужой playerId отсекается до любых мутаций: рука не должна пополняться не в свой ход
  if (playerId) {
    if (!state.players.some((p) => p.id === playerId)) {
      return fail('BAD_REQUEST', 'Player not found', 404);
    }
    if (playerId !== current.id) return fail('NOT_YOUR_TURN', 'Not your turn', 400);
  }

  // Добор разрешён только из begin_turn; пустая колода — не отказ (паритет с прежним роутом)
  if (state.turn.phase !== 'begin_turn') return fail('WRONG_PHASE', 'Not in begin_turn', 400);
  if (isPlaytestMvpState(state) && (entry.pending || state.flow?.stage !== 'active_turn' || state.flow.activePlayerId !== current.id || state.turn.has_drawn)) {
    return fail('WRONG_PHASE', 'Draw is not available in the current game state', 409);
  }

  // Б1: фаза ДОБОРА пропущена в этом ходу (Предвидение): карту не берём,
  // перетасовка сброса и maybeEndOnDeckEmpty НЕ срабатывают, сразу фаза действий.
  {
    const skippedDraw = (state.turn as any).skippedPhases as string[] | undefined;
    if (Array.isArray(skippedDraw) && skippedDraw.includes('draw')) {
      state.turn.has_drawn = true;
      state.turn.phase = 'action' as any;
      entry.logs.push({
        t: Date.now(),
        type: 'debug',
        playerId: current.id,
        details: { event: 'phase_skipped', phase: 'draw' },
      });
      const winnerSkip = checkWin(state);
      if (winnerSkip && !(state as any).winnerId) (state as any).winnerId = winnerSkip;
      return { ok: true, state, logs: entry.logs };
    }
  }

  const via: 'rest' | 'socket' = opts?.via === 'socket' ? 'socket' : 'rest';
  // The vanilla playtest has no instant reactions, so the mandatory draw is resolved directly.
  if (isPlaytestMvpState(state)) {
    let quantity = 0;
    if ((state.deck?.length ?? 0) === 0 && (state.discard?.length ?? 0) > 0) {
      const deck = state.discard!.slice();
      for (let i = deck.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
      }
      state.deck = deck;
      state.discard = [];
    }
    if ((state.deck?.length ?? 0) === 0) maybeEndOnDeckEmpty(state);
    const top = (state.deck || []).pop();
    if (top) {
      current.hand.push(top);
      quantity = 1;
    }
    state.turn.has_drawn = true;
    state.turn.phase = 'action';
    entry.logs.push({ t: Date.now(), type: 'draw', playerId: current.id, details: { mode: 'official', qty: quantity, via } });
    const winner = checkWin(state);
    if (winner && !(state as any).winnerId) (state as any).winnerId = winner;
    if (winner) transitionGameFlow(state, 'game_finished');
    return { ok: true, state, logs: entry.logs };
  }
  if ((entry as any).deferredDraw && entry.pending) return fail('BAD_REQUEST', 'A reaction is pending', 409);
  if (!state.turn.has_drawn && !(entry as any).deferredDraw) {
    if (entry.pending) return fail('BAD_REQUEST', 'A reaction is pending', 409);
    (entry as any).deferredDraw = { playerId: current.id, via, canceled: false };
    const { ctx } = ctxFor(gameId, transaction)!;
    await dispatchTrigger(ctx, current.id, 'on_opponent_would_draw' as Trigger);
    if (entry.pending) return { ok: true, state, logs: entry.logs };
    delete (entry as any).deferredDraw;
  }
  let qty = 0;
  if (!state.turn.has_drawn) {
    // Пустая колода: перетасовываем сброс в колоду (правило UU), порядок — Фишер–Йетс
    if ((state.deck?.length ?? 0) === 0 && (state.discard?.length ?? 0) > 0) {
      const deck = state.discard!.slice();
      for (let i = deck.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
      }
      state.deck = deck;
      state.discard = [];
      entry.logs.push({ t: Date.now(), type: 'debug', playerId: current.id, details: { event: 'reshuffle', size: deck.length } });
    }
    // Колода и сброс пусты: игру завершает maybeEndOnDeckEmpty, победитель по числу единорогов
    if ((state.deck?.length ?? 0) === 0) maybeEndOnDeckEmpty(state);
    const top = (state.deck || []).pop();
    if (top) {
      current.hand.push(top);
      qty = 1;
    }
    state.turn.has_drawn = true;
    // журнал добора: replay должен видеть оба пути, поэтому via в деталях
    entry.logs.push({
      t: Date.now(),
      type: 'draw',
      playerId: current.id,
      details: { mode: 'official', qty, via },
    });
  }
  // После официального добора ход всегда переходит в фазу action
  state.turn.phase = 'action' as any;

  // Победа проверяется на случай автозавершения при пустой колоде
  const winner = checkWin(state);
  // winnerId уже выставлен тайбрейкером пустой колоды — не перезаписываем
  if (winner && !(state as any).winnerId) (state as any).winnerId = winner;
  return { ok: true, state, logs: entry.logs };
}

/* ============================================================================
 * Движок реакций (6b-3c-2). Перенесён из routes/game.ts дословно.
 * Тела обработчиков оставлены как были — шим routes даёт им привычные req/res,
 * сервис возвращает RouteOutcome вместо записи в HTTP-ответ.
 * ==========================================================================*/

export type RouteOutcome = { ok: boolean; http: number; body: any };

/** Минимальный шим express-ответа: копит статус и тело вместо отправки. */
function routeShim(gameId: string, body: any, io: any) {
  const box: { http: number; body: any; done: boolean } = { http: 0, body: undefined, done: false };
  const res: any = {
    status(code: number) { box.http = code; return res; },
    json(value: any) { box.body = value; box.done = true; return value; },
    send(value: any) { box.body = value; box.done = true; return value; },
    sendStatus(code: number) { box.http = code; box.body = { message: String(code) }; box.done = true; return box.body; },
    end() { box.done = true; return undefined; },
  };
  const req: any = {
    params: { id: gameId },
    body: body || {},
    app: { get: (key: string) => (key === 'io' ? io : undefined) },
  };
  const outcome = (): RouteOutcome => ({
    ok: box.http === 0 || box.http < 400,
    http: box.http === 0 ? 200 : box.http,
    body: box.done ? box.body : { message: 'Reaction handler produced no response' },
  });
  return { req, res, outcome };
}

/** Обёртка: выполняет дословное тело обработчика в шиме и возвращает результат. */
async function runReaction(
  gameId: string,
  body: any,
  io: any,
  name: string,
  impl: (req: any, res: any, transaction?: GameTransactionContext) => any,
  transaction?: GameTransactionContext,
): Promise<RouteOutcome> {
  const { req, res, outcome } = routeShim(gameId, body, io);
  // D1b: партия окончена — ни одна реакция не проходит. Проверка стоит до impl,
  // поэтому тело обработчика не успевает мутировать состояние (карта не уходит из руки,
  // cancelLevel не растёт, pending не пересобирается).
  {
    const g = transaction?.entry ?? games.get(gameId);
    if (g) {
      const over = gameOverError(g.state);
      if (over) return { ok: false, http: over.http, body: { message: over.message, ...(over.extra || {}) } };
    }
  }
  try {
    await impl(req, res, transaction);
  } catch (e: any) {
    if (transaction) throw e;
    // Исключение внутри реакции не должно ронять процесс сокета
    console.error(`[${name}]`, e);
    return { ok: false, http: 500, body: { message: String((e && e.message) || e), where: name } };
  }
  return outcome();
}

/** Elusive Oceloticorn: карта в стойле игрока запрещает другим играть Neigh. */
/** Флаг карты из полей данных (не по имени). */
function cardFlag(state: GameState, cardId: string, flag: string): boolean {
  const c = (state.cards as any)[cardId] as any;
  return !!(c && c[flag] === true);
}

/** Elusive Oceloticorn: карта в стойле игрока запрещает другим играть отмены. */
export function hasElusiveOceloticornInStable(state: GameState, playerId: string): boolean {
  const p = state.players.find(pl => pl.id === playerId);
  if (!p) return false;
  return p.stable.some(cid => cardFlag(state, cid, 'blocks_neigh_for_others'));
}

/**
 * Единая проверка реакции (правила Даниила):
 * 1) Супер Нет нельзя отменить обычным Neigh и Counter-Neigh (перемотка её снимает);
 * 2) Элюсивный Окелотикорн в стойле запрещает другим игрокам отмены (Neigh, Super-Neigh, Counter-Neigh);
 * 3) владелец с бонус-запретом запрещает соперникам любые мгновенные карты против себя.
 * Читает только поля карт. Если ни одно поле не выставлено, allowed = true.
 */
export function canReact(state: GameState, pending: any, reactorId: string, instant: string): { allowed: boolean; reason?: string } {
  const isCancel = instant === 'neigh' || instant === 'super_neigh' || instant === 'counter_neigh';
  if (isCancel) {
    for (const p of state.players) {
      if (p.id === reactorId) continue;
      if (p.stable.some(cid => cardFlag(state, cid, 'blocks_neigh_for_others'))) {
        return { allowed: false, reason: 'Neigh is blocked by Elusive Oceloticorn' };
      }
    }
  }
  // Yay: карты этого игрока нельзя отменить (флаг на стойле актёра, не на стойле цели).
  if (isCancel && pending?.actorId && pending.actorId !== reactorId) {
    const actor = state.players.find(p => p.id === pending.actorId);
    if (actor && actor.stable.some(cid => cardFlag(state, cid, 'blocks_neigh_against_owner'))) {
      return { allowed: false, reason: 'Yay: cards played by this player cannot be neighed' };
    }
  }
  if ((instant === 'neigh' || instant === 'counter_neigh') && pending?.lastCancelCardId && cardFlag(state, pending.lastCancelCardId, 'cannot_be_neighed')) {
    return { allowed: false, reason: 'Super Neigh cannot be neighed' };
  }
  if (isCancel && pending?.uncounterable) {
    return { allowed: false, reason: 'Uncounterable: reactions are disabled' };
  }
  if (pending?.actorId && pending.actorId !== reactorId) {
    const owner = state.players.find(p => p.id === pending.actorId);
    if (owner && owner.stable.some(cid => cardFlag(state, cid, 'blocks_instants_against_owner'))) {
      return { allowed: false, reason: 'Owner forbids instant cards against them' };
    }
  }
  return { allowed: true };
}

/** POST /api/game/:id/react/redirect */
export async function reactRedirect(gameId: string, body: any = {}, io?: any, transaction?: GameTransactionContext): Promise<RouteOutcome> {
  return runReaction(gameId, body, io, 'reactRedirect', async (req: any, res: any) => {
      const entry = transaction?.entry ?? games.get(req.params.id);
      if (!entry) return res.status(404).json({ message: 'Game not found', code: 'GAME_NOT_FOUND' });
      const { state } = entry;
      let pending = entry.pending as any;
      if (!pending || (pending.kind !== 'play' && pending.kind !== 'trigger_effect' && pending.kind !== 'turn_start_effect'))
        {
          console.debug('[redirect] No pending action', { hasPending: !!pending, kind: pending && (pending as any).kind });
          try { entry.logs.push({ t: Date.now(), type: 'debug', details: { where: 'react/redirect', msg: 'No pending action', pending: pending || null } }); } catch {}
          return res.status(400).json({ message: 'No pending action' });
        }
      // Решение Геймдизайнера (DEF-03): uncounterable защищает только от Neigh/Counter-Neigh.
      // Redirect не отменяет карту, а перенаправляет эффект на другую цель, поэтому
      // флаг uncounterable не блокирует redirect ни для окон 'play', ни для trigger_effect.
      let actorId = pending.actorId;
      const by = req.body?.byPlayerId ? String(req.body.byPlayerId) : '';
      const specifiedInstantId = req.body?.instantCardId ? String(req.body.instantCardId) : '';
      const toTargetId = String(req.body?.toTargetId || '');
      if (!toTargetId) {
        console.debug('[redirect] toTargetId required');
        try { entry.logs.push({ t: Date.now(), type: 'debug', details: { where: 'react/redirect', msg: 'toTargetId required' } }); } catch {}
        return res.status(400).json({ message: 'toTargetId required' });
      }
      // reactor must be opponent
      let reactor = by ? state.players.find(p => p.id === by) || null : null;
      // В окне trigger_effect актёр также может играть redirect; ограничиваем только для 'play'
      if (reactor && reactor.id === actorId && pending.kind === 'play') {
        // Если актёр пытается сыграть redirect в окне 'play', сначала авто-резолвим ход,
        // чтобы открыть окно триггера (например, when_destroyed), и затем продолжим как обычно.
        try {
          const actor = state.players.find(p => p.id === actorId)!;
          // При необходимости performPlayNow использует preTargets/selectedTargets из pending через ctx в performPlayNow
          const result = await (async () => {
            // Сформируем выбранные цели в контексте: performPlayNow создаёт свой ctx, но он берёт selectedTargets из base.ctx,
            // которые мы уже прокинули при playWithTargets в entry.pending.preTargets. performPlayNow внутри сам учитывает ctxFor.
            return await performPlayNow(entry as any, actor, req.params.id, (pending as any).cardId, transaction);
          })();
          if (!result.ok) {
            console.debug('[redirect] Auto-resolve play failed before redirect', { error: result.error });
            try { entry.logs.push({ t: Date.now(), type: 'debug', details: { where: 'react/redirect', msg: 'Auto-resolve failed', error: result.error } }); } catch {}
            return res.status(400).json({ message: result.error || 'Auto-resolve failed' });
          }
          // После авто-резолва pending должен быть обновлён (trigger_effect). Обновим локальную ссылку.
          if (!entry.pending || ((entry.pending as any).kind !== 'trigger_effect' && (entry.pending as any).kind !== 'turn_start_effect')) {
            console.debug('[redirect] No trigger window after auto-resolve');
            try { entry.logs.push({ t: Date.now(), type: 'debug', details: { where: 'react/redirect', msg: 'No trigger window after auto-resolve' } }); } catch {}
            return res.status(400).json({ message: 'No pending action' });
          }
        } catch (e) {
          console.debug('[redirect] Exception during auto-resolve before redirect', { error: String(e) });
          try { entry.logs.push({ t: Date.now(), type: 'debug', details: { where: 'react/redirect', msg: 'Exception during auto-resolve', error: String(e) } }); } catch {}
          return res.status(400).json({ message: 'Auto-resolve exception' });
        }
      }
      // Обновим pending после возможного авто-резолва
      pending = entry.pending as any;
      actorId = pending.actorId;
      // reactor может быть переопределён после авто-резолва (на случай смены actorId)
      if (!reactor) reactor = state.players.find(p => p.id !== actorId) || null;
      if (!reactor) {
        console.debug('[redirect] No opponent available to react', { actorId, players: state.players.map(p => p.id) });
        try { entry.logs.push({ t: Date.now(), type: 'debug', details: { where: 'react/redirect', msg: 'No opponent available to react', actorId } }); } catch {}
        return res.status(400).json({ message: 'No opponent available to react' });
      }
      // Choose instant with subtype 'redirect'
      let instantId = specifiedInstantId;
      if (instantId) {
        if (!reactor.hand.includes(instantId)) {
          console.debug('[redirect] Provided instant not in reactor hand', { reactor: reactor.id, instantId });
          try { entry.logs.push({ t: Date.now(), type: 'debug', details: { where: 'react/redirect', msg: 'Instant not in reactor hand', reactor: reactor.id, instantId } }); } catch {}
          return res.status(400).json({ message: 'Instant not in reactor hand' });
        }
        const c = state.cards[instantId] as any;
        if (!c || c.type !== 'instant' || String(c.instant_subtype) !== 'redirect') {
          console.debug('[redirect] Provided card is not a redirect instant', { card: c && { id: instantId, type: c?.type, sub: c?.instant_subtype } });
          try { entry.logs.push({ t: Date.now(), type: 'debug', details: { where: 'react/redirect', msg: 'Provided card is not a redirect instant', cardId: instantId, cardType: c?.type, sub: c?.instant_subtype } }); } catch {}
          return res.status(400).json({ message: 'Provided card is not a redirect instant' });
        }
      } else {
        const found = reactor.hand.find(cid => {
          const c = state.cards[cid] as any;
          return c && c.type === 'instant' && String(c.instant_subtype) === 'redirect';
        });
        if (!found) {
          console.debug('[redirect] No redirect instant in hand to react', { reactor: reactor.id, hand: reactor.hand });
          try { entry.logs.push({ t: Date.now(), type: 'debug', details: { where: 'react/redirect', msg: 'No redirect instant in hand to react', reactor: reactor.id } }); } catch {}
          return res.status(400).json({ message: 'No redirect instant in hand to react' });
        }
        instantId = found;
      }
      // Get the effect we're trying to redirect
      let card: any;
      let eff: any;
      let action: any;
  
      if (pending.kind === 'play') {
        // For play actions, find the first destroy effect
        card = state.cards[(pending as any).cardId] as any;
        const effects = (card?.effects as any[]) || [];
        eff = effects.find(ef => (ef.trigger === 'on_play' || ef.trigger === 'immediate'));
        action = eff?.actions?.find((a: any) => a.kind === 'destroy');
      } else if (pending.kind === 'trigger_effect' || pending.kind === 'turn_start_effect') {
        // For trigger effects, use the specified effect
        card = state.cards[(pending as any).sourceCardId] as any;
        eff = ((card?.effects as any[]) || [])[Number((pending as any).effectIdx)] as any;
        action = eff; // The effect itself is the action for trigger effects
      }
  
      if (!eff) {
        console.debug('[redirect] No effect found', { 
          pendingKind: pending.kind, 
          cardId: (pending as any).cardId || (pending as any).sourceCardId,
          effects: card?.effects?.length
        });
        try { 
          entry.logs.push({ 
            t: Date.now(), 
            type: 'debug', 
            details: { 
              where: 'react/redirect', 
              msg: 'No effect found for redirect', 
              pendingKind: pending.kind,
              cardId: (pending as any).cardId || (pending as any).sourceCardId
            } 
          }); 
        } catch {}
        return res.status(400).json({ message: 'No effect found for redirect' });
      }
  
      // For play actions, we need a destroy action to redirect
      if (pending.kind === 'play' && !action) {
        console.debug('[redirect] No destroy action to redirect in play', { pendingKind: pending.kind });
        try { 
          entry.logs.push({ 
            t: Date.now(), 
            type: 'debug', 
            details: { 
              where: 'react/redirect', 
              msg: 'No destroy action to redirect in play', 
              pendingKind: pending.kind 
            } 
          }); 
        } catch {}
        return res.status(400).json({ message: 'No destroy action to redirect' });
      }
  
      // Get the target selection - for trigger effects, use the effect's targets directly
      const sel = action?.targets || action?.target || (pending.kind !== 'play' ? action : {});
      const scope = String(sel?.scope || 'opponent');
      const zone = String(sel?.zone || 'stable');
      const group = sel?.filters?.card_group as string | undefined;
      // Для trigger_effect берём базового актёра как владельца sourceCardId (владелец карты с эффектом),
      // чтобы scope корректно интерпретировался (например, when_destroyed уничтожает у «opponent» владельца триггера)
      let baseActorId = actorId;
      if (pending.kind === 'trigger_effect' || pending.kind === 'turn_start_effect') {
        const srcId = (pending as any).sourceCardId as string;
        if (srcId) {
          const owner = state.players.find(p =>
            p.stable.includes(srcId) || p.hand.includes(srcId) || p.discard.includes(srcId) || p.nursery.includes(srcId) || p.field.includes(srcId)
          );
          if (owner) baseActorId = owner.id;
        }
      }
      console.debug('[redirect] Calculated selector', { scope, zone, group, actorId, baseActorId, pendingKind: pending.kind, reactorId: reactor.id, toTargetId });
      try { entry.logs.push({ t: Date.now(), type: 'debug', details: { where: 'react/redirect', msg: 'selector', scope, zone, group, actorId, baseActorId, pendingKind: pending.kind, toTargetId } }); } catch {}
      const owners = scope === 'self' ? [state.players.find(p => p.id === baseActorId)!]
        : scope === 'opponent' ? state.players.filter(p => p.id !== baseActorId)
        : state.players.slice();
      const zoneGetter = (p: any): string[] => zone === 'stable' ? p.stable : zone === 'hand' ? p.hand : zone === 'discard' ? p.discard : zone === 'nursery' ? p.nursery : zone === 'field' ? p.field : zone === 'deck' ? (state.deck || []) : [];
      let ok = false;
      // Если для данного источника уже указаны ignoreTargets — не позволяем редирект на игнорируемую цель
      try {
        const sourceId = pending.kind === 'play' ? String((pending as any).cardId) : String((pending as any).sourceCardId || '');
        const ignored = sourceId && (pending as any).ignoreTargets && (pending as any).ignoreTargets[sourceId] && (pending as any).ignoreTargets[sourceId].includes(toTargetId);
        if (ignored) {
          return res.status(400).json({ message: 'Redirect target is ignored for this effect' });
        }
      } catch {}
      for (const own of owners) {
        const arr = zoneGetter(own);
        if (arr.includes(toTargetId)) {
          const c = state.cards[toTargetId] as any;
          if (matchesCardGroup(c, group)) { ok = true; break; }
        }
      }
      // В окне trigger_effect допускаем более мягкую проверку: если цель валидна по группе и находится в чьём-либо стойле,
      if (!ok && (pending.kind === 'trigger_effect' || pending.kind === 'turn_start_effect') && zone === 'stable') {
        const anyOwnerHas = state.players.some(p => p.stable.includes(toTargetId));
        if (anyOwnerHas) {
          const c = state.cards[toTargetId] as any;
          if (matchesCardGroup(c, group)) ok = true;
        }
      }
      if (!ok) {
        console.debug('[redirect] Invalid redirect target', { toTargetId, owners: owners.map(o => o.id), zone, group });
        try { entry.logs.push({ t: Date.now(), type: 'debug', details: { where: 'react/redirect', msg: 'Invalid redirect target', toTargetId, owners: owners.map(o => o.id), zone, group } }); } catch {}
        return res.status(400).json({ message: 'Invalid redirect target' });
      }
      { const cr = canReact(state, entry.pending, reactor.id, 'redirect'); if (!cr.allowed) return res.status(400).json({ message: cr.reason }); }
      // Consume instant
      const idx = reactor.hand.indexOf(instantId);
      reactor.hand.splice(idx, 1);
      reactor.discard.push(instantId);
      // Update pending
      entry.pending = { ...pending, redirects: { toTargetId, by: reactor.id, at: Date.now() } } as any;
      // Reset reaction window timer
      schedulePendingResolution(req.params.id, 5000, transaction);
      entry.logs.push({ t: Date.now(), type: 'react', playerId: reactor.id, details: { kind: 'redirect', toTargetId, instantCardId: instantId } });
      if (!transaction) {
        try {
          const socketIo: any = (req.app as any).get('io');
          socketIo?.to?.(`game:${req.params.id}`)?.emit?.('pending_update', entry.pending);
          socketIo?.to?.(`game:${req.params.id}`)?.emit?.('logs_update', entry.logs.slice(-100));
        } catch {}
      }
      res.json({ pending: entry.pending });
  }, transaction);
}

/** POST /api/game/:id/react/intercept_steal */
export async function reactInterceptSteal(gameId: string, body: any = {}, io?: any): Promise<RouteOutcome> {
  return runReaction(gameId, body, io, 'reactInterceptSteal', async (req: any, res: any) => {
      const entry = games.get(req.params.id);
      if (!entry) return res.status(404).json({ message: 'Game not found' });
      const { state } = entry;
      const pending = entry.pending;
      if (!pending || (pending.kind !== 'play' && pending.kind !== 'turn_start_effect' && pending.kind !== 'trigger_effect')) {
        return res.status(400).json({ message: 'No pending action to intercept' });
      }
      // Разрешаем intercept даже при uncounterable для окон с действием steal.
      // Для trigger_effect дополнительно уважаем allow_intercept.
      if ((pending as any).kind === 'trigger_effect' && !(pending as any).allow_intercept) {
        return res.status(400).json({ message: 'Intercept not allowed for this trigger' });
      }
      const actorId = pending.actorId;
      const by = req.body?.byPlayerId ? String(req.body.byPlayerId) : '';
      const specifiedInstantId = req.body?.instantCardId ? String(req.body.instantCardId) : '';
      let receiverPlayerId = req.body?.receiverPlayerId ? String(req.body.receiverPlayerId) : '';
      // Reactor must be opponent
      let reactor = by ? state.players.find(p => p.id === by) || null : null;
      if (reactor && reactor.id === actorId) return res.status(400).json({ message: 'Actor cannot react' });
      if (!reactor) reactor = state.players.find(p => p.id !== actorId) || null;
      if (!reactor) return res.status(400).json({ message: 'No opponent available to react' });
      { const cr = canReact(state, entry.pending, reactor.id, 'intercept'); if (!cr.allowed) return res.status(400).json({ message: cr.reason }); }
      if (!receiverPlayerId) receiverPlayerId = reactor.id;
      // Validate receiver id
      const receiverExists = state.players.some(p => p.id === receiverPlayerId);
      if (!receiverExists) return res.status(400).json({ message: 'Invalid receiver player id' });
      // Choose instant with subtype 'intercept'
      let instantId = specifiedInstantId;
      if (instantId) {
        if (!reactor.hand.includes(instantId)) return res.status(400).json({ message: 'Instant not in reactor hand' });
        const c = state.cards[instantId] as any;
        if (!c || c.type !== 'instant' || String(c.instant_subtype) !== 'intercept') {
          return res.status(400).json({ message: 'Provided card is not an intercept instant' });
        }
      } else {
        const found = reactor.hand.find(cid => {
          const c = state.cards[cid] as any;
          return c && c.type === 'instant' && String(c.instant_subtype) === 'intercept';
        });
        if (!found) return res.status(400).json({ message: 'No intercept instant in hand to react' });
        instantId = found;
      }
      // Validate pending has a steal action
      let hasSteal = false;
      if (pending.kind === 'play') {
        const card = state.cards[pending.cardId] as any;
        const eff = ((card?.effects as any[]) || []).find((ef: any) => (ef.trigger === 'on_play' || ef.trigger === 'immediate')) as any;
        hasSteal = !!(eff && Array.isArray(eff.actions) && eff.actions.some((a: any) => a.kind === 'steal'));
      } else if (pending.kind === 'turn_start_effect') {
        const scid = (pending as any).sourceCardId as string;
        const eidx = Number((pending as any).effectIdx);
        const card = state.cards[scid] as any;
        const eff = ((card?.effects as any[]) || [])[eidx] as any;
        hasSteal = !!(eff && eff.trigger === 'on_turn_start' && Array.isArray(eff.actions) && eff.actions.some((a: any) => a.kind === 'steal'));
      } else if (pending.kind === 'trigger_effect') {
        const scid = (pending as any).sourceCardId as string;
        const eidx = Number((pending as any).effectIdx);
        const card = state.cards[scid] as any;
        const eff = ((card?.effects as any[]) || [])[eidx] as any;
        hasSteal = !!(eff && (eff.trigger === 'when_destroyed' || eff.trigger === 'on_enter_stable' || eff.trigger === 'on_play') && Array.isArray(eff.actions) && eff.actions.some((a: any) => a.kind === 'steal'));
      }
      if (!hasSteal) return res.status(400).json({ message: 'Pending card has no steal to intercept' });
      // Если окно uncounterable, но есть steal — перехват всё равно разрешён
      // Consume instant
      const idx = reactor.hand.indexOf(instantId);
      reactor.hand.splice(idx, 1);
      reactor.discard.push(instantId);
      // Update pending (store metadata)
      entry.pending = { ...(pending as any), intercept: { receiverPlayerId, by: reactor.id, at: Date.now() } } as any;
      // Reset reaction window timer
      schedulePendingResolution(req.params.id, 10000);
      entry.logs.push({ t: Date.now(), type: 'react', playerId: reactor.id, details: { kind: 'intercept', receiverPlayerId, instantCardId: instantId } });
      try {
        const io: any = (req.app as any).get('io');
        io?.to?.(`game:${req.params.id}`)?.emit?.('pending_update', entry.pending);
        io?.to?.(`game:${req.params.id}`)?.emit?.('logs_update', entry.logs.slice(-100));
      } catch {}
      res.json({ pending: entry.pending });
  });
}

/** POST /api/game/:id/react/intercept */
export async function reactIntercept(gameId: string, body: any = {}, io?: any): Promise<RouteOutcome> {
  return runReaction(gameId, body, io, 'reactIntercept', async (req: any, res: any) => {
      const entry = games.get(req.params.id);
      if (!entry) return res.status(404).json({ message: 'Game not found' });
      const { state } = entry;
      const p: any = entry.pending;
      if (!p || (p.kind !== 'play' && p.kind !== 'trigger_effect' && p.kind !== 'turn_start_effect')) {
        return res.status(400).json({ message: 'No pending reactable action' });
      }
      const receiverPlayerId = req.body?.receiverPlayerId ? String(req.body.receiverPlayerId) : '';
      if (!receiverPlayerId) return res.status(400).json({ message: 'receiverPlayerId required' });
      const by = req.body?.byPlayerId ? String(req.body.byPlayerId) : '';
      const actorId = p.actorId;
      let reactor = by ? state.players.find(pl => pl.id === by) || null : null;
      if (!reactor) reactor = state.players.find(pl => pl.id !== actorId) || null;
      if (!reactor) return res.status(400).json({ message: 'No opponent available to react' });
      if (!state.players.some(pl => pl.id === receiverPlayerId)) return res.status(404).json({ message: 'receiverPlayerId not found' });
      // Note: intercept is allowed even if uncounterable, since it's not a cancel.
      (entry.pending as any).intercept = { receiverPlayerId };
      // Extend timer by +5000ms
      {
        const now = Date.now();
        const prevExp = typeof (entry.pending as any).expiresAt === 'number' ? (entry.pending as any).expiresAt : now;
        const remaining = Math.max(0, prevExp - now);
        schedulePendingResolution(req.params.id, remaining + 5000);
      }
      entry.logs.push({ t: Date.now(), type: 'react', playerId: reactor.id, details: { kind: 'intercept', receiverPlayerId } });
      try {
        const io: any = (req.app as any).get('io');
        io?.to?.(`game:${req.params.id}`)?.emit?.('pending_update', entry.pending);
        io?.to?.(`game:${req.params.id}`)?.emit?.('logs_update', entry.logs.slice(-100));
      } catch {}
      res.json({ pending: entry.pending, state });
  });
}

/** POST /api/game/:id/react/prevent */
export async function reactPrevent(gameId: string, body: any = {}, io?: any): Promise<RouteOutcome> {
  return runReaction(gameId, body, io, 'reactPrevent', async (req: any, res: any) => {
      const entry = games.get(req.params.id);
      if (!entry) return res.status(404).json({ message: 'Game not found' });
      const { state } = entry;
      const pending = entry.pending as any;
      if (!pending || (pending.kind !== 'play' && pending.kind !== 'turn_start_effect' && pending.kind !== 'trigger_effect')) {
        return res.status(400).json({ message: 'No pending reactable action' });
      }
      if ((pending as any).uncounterable) return res.status(400).json({ message: 'Uncounterable: reactions are disabled' });
      const actorId = pending.actorId;
      const by = req.body?.byPlayerId ? String(req.body.byPlayerId) : '';
      let reactor = by ? state.players.find(p => p.id === by) || null : null;
      if (reactor && reactor.id === actorId) return res.status(400).json({ message: 'Actor cannot react' });
      if (!reactor) reactor = state.players.find(p => p.id !== actorId) || null;
      if (!reactor) return res.status(400).json({ message: 'No opponent available to react' });
      // Determine source card id of the pending effect
      const sourceCardId = pending.kind === 'play' ? String(pending.cardId) : String(pending.sourceCardId);
      (entry.pending as any).preventEffects = { ...(pending.preventEffects || {}), [sourceCardId]: true };
      // Extend timer by +5000ms from current remaining
      {
        const now = Date.now();
        const prevExp = typeof (entry.pending as any).expiresAt === 'number' ? (entry.pending as any).expiresAt : now;
        const remaining = Math.max(0, prevExp - now);
        schedulePendingResolution(req.params.id, remaining + 5000);
      }
      entry.logs.push({ t: Date.now(), type: 'react', playerId: reactor.id, details: { kind: 'prevent', sourceCardId } });
      try {
        const io: any = (req.app as any).get('io');
        io?.to?.(`game:${req.params.id}`)?.emit?.('pending_update', entry.pending);
        io?.to?.(`game:${req.params.id}`)?.emit?.('logs_update', entry.logs.slice(-100));
      } catch {}
      res.json({ pending: entry.pending, state });
  });
}

/** POST /api/game/:id/react/ignore_target */
export async function reactIgnoreTarget(gameId: string, body: any = {}, io?: any): Promise<RouteOutcome> {
  return runReaction(gameId, body, io, 'reactIgnoreTarget', async (req: any, res: any) => {
      const entry = games.get(req.params.id);
      if (!entry) return res.status(404).json({ message: 'Game not found' });
      const { state } = entry;
      const pending = entry.pending as any;
      if (!pending || (pending.kind !== 'play' && pending.kind !== 'turn_start_effect' && pending.kind !== 'trigger_effect')) {
        return res.status(400).json({ message: 'No pending reactable action' });
      }
      if ((pending as any).uncounterable) return res.status(400).json({ message: 'Uncounterable: reactions are disabled' });
      const targetId = req.body?.targetId ? String(req.body.targetId) : '';
      if (!targetId) return res.status(400).json({ message: 'targetId required' });
      const actorId = pending.actorId;
      const by = req.body?.byPlayerId ? String(req.body.byPlayerId) : '';
      let reactor = by ? state.players.find(p => p.id === by) || null : null;
      if (reactor && reactor.id === actorId) return res.status(400).json({ message: 'Actor cannot react' });
      if (!reactor) reactor = state.players.find(p => p.id !== actorId) || null;
      if (!reactor) return res.status(400).json({ message: 'No opponent available to react' });
      const sourceCardId = pending.kind === 'play' ? String(pending.cardId) : String(pending.sourceCardId);
      const prev = (pending.ignoreTargets && pending.ignoreTargets[sourceCardId]) || [];
      const next = prev.includes(targetId) ? prev : prev.concat(targetId);
      (entry.pending as any).ignoreTargets = { ...(pending.ignoreTargets || {}), [sourceCardId]: next };
      // Extend timer
      {
        const now = Date.now();
        const prevExp = typeof (entry.pending as any).expiresAt === 'number' ? (entry.pending as any).expiresAt : now;
        const remaining = Math.max(0, prevExp - now);
        schedulePendingResolution(req.params.id, remaining + 5000);
      }
      entry.logs.push({ t: Date.now(), type: 'react', playerId: reactor.id, details: { kind: 'ignore_target', sourceCardId, targetId } });
      try {
        const io: any = (req.app as any).get('io');
        io?.to?.(`game:${req.params.id}`)?.emit?.('pending_update', entry.pending);
        io?.to?.(`game:${req.params.id}`)?.emit?.('logs_update', entry.logs.slice(-100));
      } catch {}
      res.json({ pending: entry.pending, state });
  });
}

/** POST /api/game/:id/react/neigh */
export async function reactNeigh(gameId: string, body: any = {}, io?: any, transaction?: GameTransactionContext): Promise<RouteOutcome> {
  return runReaction(gameId, body, io, 'reactNeigh', async (req: any, res: any) => {
      const entry = transaction?.entry ?? games.get(req.params.id);
      if (!entry) return res.status(404).json({ message: 'Game not found' });
      const { state } = entry;
      const by = req.body?.byPlayerId ? String(req.body.byPlayerId) : '';
      const specifiedInstantId = req.body?.instantCardId ? String(req.body.instantCardId) : '';
      if (!entry.pending || (entry.pending.kind !== 'play' && entry.pending.kind !== 'turn_start_effect' && entry.pending.kind !== 'trigger_effect')) {
        return res.status(400).json({ message: 'No pending action' });
      }
      // Elusive Oceloticorn: запрещает другим игрокам играть Neigh
      if (by) {
        const blockedOwner = state.players.find(p => hasElusiveOceloticornInStable(state, p.id) && p.id !== by);
        if (blockedOwner) {
          return res.status(400).json({ message: 'Neigh is blocked by Elusive Oceloticorn' });
        }
      }
      if (by && state.players.find(p => p.id === by)?.noNeighUntilEndOfTurn) return res.status(400).json({ message: 'Objection: Neigh is blocked for you until end of turn' });
      if ((entry.pending as any).uncounterable) return res.status(400).json({ message: 'Uncounterable: reactions are disabled' });
      if (by) { const cr = canReact(state, entry.pending, by, 'neigh'); if (!cr.allowed) return res.status(400).json({ message: cr.reason }); }
      // Определяем реагирующего игрока до проверки общих ограничений карты.
      const actorId = entry.pending.actorId;
      let reactor = by ? state.players.find(p => p.id === by) || null : null;
      if (reactor && reactor.id === actorId) return res.status(400).json({ message: 'Actor cannot cancel own play' });
      if (!reactor) {
        // Auto-pick first opponent with a valid instant in hand
        reactor = state.players.find(p => p.id !== actorId && p.hand.some(cid => {
          const c = state.cards[cid] as any;
          return c && c.type === 'instant' && (c.instant_subtype === 'neigh' || c.instant_subtype === 'super_neigh');
        })) || null;
      }
      if (!reactor) return res.status(400).json({ message: 'No opponent available to react' });
      if (state.players.some(p => p.id !== reactor!.id && p.stable.some(cid => {
        const card = state.cards[cid] as any;
        return card?.blocks_neigh_for_others === true || card?.static_properties?.blocks_neigh_for_others === true;
      }))) return res.status(400).json({ message: 'Neigh is blocked by a stable effect' });
      // Choose instant card to consume
      let instantId = specifiedInstantId;
      if (instantId) {
        if (!reactor.hand.includes(instantId)) return res.status(400).json({ message: 'Instant not in reactor hand' });
        const c = state.cards[instantId] as any;
        if (!c || c.type !== 'instant' || !['neigh','super_neigh'].includes(String(c.instant_subtype))) {
          return res.status(400).json({ message: 'Provided card is not a valid instant reaction' });
        }
      } else {
        const found = reactor.hand.find(cid => {
          const c = state.cards[cid] as any;
          return c && c.type === 'instant' && (c.instant_subtype === 'neigh' || c.instant_subtype === 'super_neigh');
        });
        if (!found) return res.status(400).json({ message: 'No valid instant in hand to react' });
        instantId = found;
      }
      // Consume the instant: move from hand to discard
      const idx = reactor.hand.indexOf(instantId);
      reactor.hand.splice(idx, 1);
      reactor.discard.push(instantId);
      const inst = state.cards[instantId] as any;
      const subtype = String(inst.instant_subtype || 'neigh');
      // Neigh/super_neigh add to cancel stack; do not resolve immediately—let timer handle it
      const was = (entry.pending as any).cancelLevel || 0;
      (entry.pending as any).cancelLevel = was + (subtype === 'super_neigh' ? 2 : 1);
      (entry.pending as any).lastCancelBy = reactor.id;
      (entry.pending as any).lastCancelCardId = instantId;
      entry.logs.push({ t: Date.now(), type: 'react', playerId: reactor.id, details: { kind: subtype, cancelLevel: (entry.pending as any).cancelLevel, instantCardId: instantId } });
      // Событие возникает после оплаты карты и не заменяет текущее окно.
      const reactionContext = ctxFor(gameId, transaction);
      if (reactionContext) await dispatchTrigger(reactionContext.ctx, reactor.id, 'on_opponent_plays_neigh', instantId);
      // Таймер и Socket-публикация должны пережить только успешный commit; REST сохраняет прежнее поведение.
      schedulePendingResolution(req.params.id, 5000, transaction);
      if (!transaction) {
        try {
          const io: any = (req.app as any).get('io');
          io?.to?.(`game:${req.params.id}`)?.emit?.('state_update', state);
          io?.to?.(`game:${req.params.id}`)?.emit?.('pending_update', entry.pending);
          io?.to?.(`game:${req.params.id}`)?.emit?.('logs_update', entry.logs.slice(-100));
        } catch {}
      }
      res.json({ pending: entry.pending, state });
  });
}

/** POST /api/game/:id/react/counter_neigh */
export async function reactCounterNeigh(gameId: string, body: any = {}, io?: any): Promise<RouteOutcome> {
  return runReaction(gameId, body, io, 'reactCounterNeigh', async (req: any, res: any) => {
      const entry = games.get(req.params.id);
      if (!entry) return res.status(404).json({ message: 'Game not found' });
      const { state } = entry;
      const by = req.body?.byPlayerId ? String(req.body.byPlayerId) : '';
      const specifiedInstantId = req.body?.instantCardId ? String(req.body.instantCardId) : '';
      if (!entry.pending || (entry.pending.kind !== 'play' && entry.pending.kind !== 'turn_start_effect' && entry.pending.kind !== 'trigger_effect')) {
        return res.status(400).json({ message: 'No pending action' });
      }
      // Elusive Oceloticorn: запрещает другим игрокам играть Neigh-подобные карты
      if (by) {
        const blockedOwner = state.players.find(p => hasElusiveOceloticornInStable(state, p.id) && p.id !== by);
        if (blockedOwner) {
          return res.status(400).json({ message: 'Counter-Neigh is blocked by Elusive Oceloticorn' });
        }
      }
      if ((entry.pending as any).uncounterable) return res.status(400).json({ message: 'Uncounterable: reactions are disabled' });
      const actorId = entry.pending.actorId;
      let reactor = by ? state.players.find(p => p.id === by) || null : null;
      if (reactor && reactor.id === actorId) {
        // allowed to counter-neigh own play; do not restrict
      }
      if (!reactor) reactor = state.players.find(p => p.id !== actorId) || null;
      if (!reactor) return res.status(400).json({ message: 'No opponent available to react' });
      { const cr = canReact(state, entry.pending, reactor.id, 'counter_neigh'); if (!cr.allowed) return res.status(400).json({ message: cr.reason }); }
      // Find a counter_neigh instant
      let instantId = specifiedInstantId;
      if (instantId) {
        if (!reactor.hand.includes(instantId)) return res.status(400).json({ message: 'Instant not in reactor hand' });
        const c = state.cards[instantId] as any;
        if (!c || c.type !== 'instant' || String(c.instant_subtype) !== 'counter_neigh') {
          return res.status(400).json({ message: 'Provided card is not a counter_neigh instant' });
        }
      } else {
        const found = reactor.hand.find(cid => {
          const c = state.cards[cid] as any;
          return c && c.type === 'instant' && String(c.instant_subtype) === 'counter_neigh';
        });
        if (!found) return res.status(400).json({ message: 'No counter_neigh instant in hand to react' });
        instantId = found;
      }
      // Consume
      const idx = reactor.hand.indexOf(instantId);
      reactor.hand.splice(idx, 1);
      reactor.discard.push(instantId);
      // Decrease cancelLevel (not below 0)
      const was = (entry.pending as any).cancelLevel || 0;
      (entry.pending as any).cancelLevel = Math.max(0, was - 1);
      entry.logs.push({ t: Date.now(), type: 'react', playerId: reactor.id, details: { kind: 'counter_neigh', cancelLevel: (entry.pending as any).cancelLevel, instantCardId: instantId } });
      // Restart timer
      schedulePendingResolution(req.params.id, 10000);
      try {
        const io: any = (req.app as any).get('io');
        io?.to?.(`game:${req.params.id}`)?.emit?.('pending_update', entry.pending);
        io?.to?.(`game:${req.params.id}`)?.emit?.('logs_update', entry.logs.slice(-100));
      } catch {}
      res.json({ pending: entry.pending, state });
  });
}

/** POST /api/game/:id/react/hypnorog */
export async function reactHypnorog(gameId: string, body: any = {}, io?: any): Promise<RouteOutcome> {
  return runReaction(gameId, body, io, 'reactHypnorog', async (req: any, res: any) => {
      const entry = games.get(req.params.id);
      if (!entry) return res.status(404).json({ message: 'Game not found' });
      const { state } = entry;
      const pending = entry.pending as any;
      if (!pending || (pending.kind !== 'play' && pending.kind !== 'turn_start_effect' && pending.kind !== 'trigger_effect')) {
        return res.status(400).json({ message: 'No pending reactable action' });
      }
      if ((pending as any).uncounterable) return res.status(400).json({ message: 'Uncounterable: reactions are disabled' });
      const actorId = pending.actorId;
      const by = req.body?.byPlayerId ? String(req.body.byPlayerId) : '';
      const discardCardId = req.body?.discardCardId ? String(req.body.discardCardId) : '';
      { const cr = canReact(state, entry.pending, by, 'hypnorog'); if (!cr.allowed) return res.status(400).json({ message: cr.reason }); }
      if (!discardCardId) return res.status(400).json({ message: 'discardCardId required' });
      // reactor must be opponent
      let reactor = by ? state.players.find(p => p.id === by) || null : null;
      if (reactor && reactor.id === actorId) return res.status(400).json({ message: 'Actor cannot react' });
      if (!reactor) reactor = state.players.find(p => p.id !== actorId) || null;
      if (!reactor) return res.status(400).json({ message: 'No opponent available to react' });
      // verify card is in reactor hand
      const idx = reactor.hand.indexOf(discardCardId);
      if (idx === -1) return res.status(400).json({ message: 'Card to discard not in reactor hand' });
      if (pending.kind === 'play') {
        // Pending card must be a unicorn with on_play/immediate effects
        const pendingCard = state.cards[pending.cardId] as any;
        if (!hasUnicornOnPlayEffect(pendingCard)) return res.status(400).json({ message: 'Pending card is not a unicorn with on_play/immediate effects' });
      } else {
        // turn_start_effect: убедимся, что источник — единорог с on_turn_start
        const card = state.cards[pending.sourceCardId] as any;
        const t = String(card?.type || '');
        const isUni = isUnicornCard(t);
        if (!isUni) return res.status(400).json({ message: 'Source is not a unicorn' });
        const eff = (card?.effects || [])[pending.effectIdx] as any;
        if (!eff || eff.trigger !== 'on_turn_start') return res.status(400).json({ message: 'Pending is not turn_start effect' });
      }
      // Consume discard
      reactor.hand.splice(idx, 1);
      reactor.discard.push(discardCardId);
      // Mark hypnorog cancel on pending
      const prev = (entry.pending as any) || {};
      (entry.pending as any) = { ...prev, hypnorog: { ...(prev.hypnorog || {}), cancel: true, by: reactor.id, discardCardId } };
      // Restart/extend reaction window timer (cascade extension)
      {
        const now = Date.now();
        const prevExp = typeof (entry.pending as any).expiresAt === 'number' ? (entry.pending as any).expiresAt : now;
        const remaining = Math.max(0, prevExp - now);
        // extend by +5000ms from current remaining
        schedulePendingResolution(req.params.id, remaining + 5000);
      }
      entry.logs.push({ t: Date.now(), type: 'react', playerId: reactor.id, details: { kind: 'hypnorog', discardCardId } });
      try {
        const io: any = (req.app as any).get('io');
        io?.to?.(`game:${req.params.id}`)?.emit?.('state_update', state);
        io?.to?.(`game:${req.params.id}`)?.emit?.('pending_update', entry.pending);
        io?.to?.(`game:${req.params.id}`)?.emit?.('logs_update', entry.logs.slice(-100));
      } catch {}
      res.json({ pending: entry.pending, state });
  });
}

/**
 * Закрытие отменённого розыгрыша (cancelLevel > 0). Точки вызова обязаны быть общими:
 * таймер окна (schedulePendingResolution) и явный resolvePendingNow. Две копии логики
 * разъехались — карта отменённого Neigh оставалась в руке (BUG-02, e2e A5).
 * Перемотка (rewindPlayCancel) возвращает карту на верх колоды (правило Даниила),
 * обычная отмена (Neigh / Super Neigh) отправляет её в сброс владельца:
 * «Stop that player's card from being played and send it to the discard pile».
 */
function resolveCancelledPlay(state: GameState, pend: any): void {
  if (!pend) return;
  if (pend.rewindPlayCancel) { moveRewoundPlayToDeck(state, pend); return; }
  const actor = state.players.find(p => p.id === pend.actorId);
  if (!actor) return;
  const idx = actor.hand.indexOf(pend.cardId);
  if (idx === -1) return;
  actor.hand.splice(idx, 1);
  actor.discard.push(pend.cardId);
}

/**
 * Перемотка отменила розыгрыш: карта уходит из руки актёра на верх колоды.
 * Верх колоды — конец массива (executor делает deck.pop()).
 */
function moveRewoundPlayToDeck(state: GameState, pend: any): void {
  if (!pend || !pend.rewindPlayCancel) return;
  const actor = state.players.find(p => p.id === pend.actorId);
  if (!actor) return;
  const idx = actor.hand.indexOf(pend.cardId);
  if (idx === -1) return;
  actor.hand.splice(idx, 1);
  const st: any = state;
  if (!st.deck) st.deck = [];
  st.deck.push(pend.cardId);
  pend.rewindPlayCancel = false;
}

/** POST /api/game/:id/react/rewind */
export async function reactRewind(gameId: string, body: any = {}, io?: any): Promise<RouteOutcome> {
  return runReaction(gameId, body, io, 'reactRewind', async (req: any, res: any) => {
      const entry = games.get(req.params.id);
      if (!entry) return res.status(404).json({ message: 'Game not found' });
      const { state } = entry;
      const by = req.body?.byPlayerId ? String(req.body.byPlayerId) : '';
      const specifiedInstantId = req.body?.instantCardId ? String(req.body.instantCardId) : '';
      if (!entry.pending || entry.pending.kind !== 'play') return res.status(400).json({ message: 'No pending play' });
      const actorId = entry.pending.actorId;
      let reactor = by ? state.players.find(p => p.id === by) || null : null;
      if (!reactor) reactor = state.players.find(p => p.id !== actorId) || null;
      if (!reactor) return res.status(400).json({ message: 'No opponent available to react' });
      { const cr = canReact(state, entry.pending, reactor.id, 'rewind'); if (!cr.allowed) return res.status(400).json({ message: cr.reason }); }
      // Find a rewind instant
      let instantId = specifiedInstantId;
      if (instantId) {
        if (!reactor.hand.includes(instantId)) return res.status(400).json({ message: 'Instant not in reactor hand' });
        const c = state.cards[instantId] as any;
        if (!c || c.type !== 'instant' || String(c.instant_subtype) !== 'rewind') {
          return res.status(400).json({ message: 'Provided card is not a rewind instant' });
        }
      } else {
        const found = reactor.hand.find(cid => {
          const c = state.cards[cid] as any;
          return c && c.type === 'instant' && String(c.instant_subtype) === 'rewind';
        });
        if (!found) return res.status(400).json({ message: 'No rewind instant in hand to react' });
        instantId = found;
      }
      // Consume
      const idx = reactor.hand.indexOf(instantId);
      reactor.hand.splice(idx, 1);
      reactor.discard.push(instantId);
      // Перемотка = супер-отмена (правило Даниила, вариант B):
      // 1) над картой уже висит отмена (Neigh / Super Neigh / Rewind) — перемотка отменяет её:
      //    отменяющая карта уходит на верх колоды, её вес снимается, отмена сбрасывается;
      // 2) отмены нет — перемотка отменяет сам розыгрыш: +1 к cancelLevel, карта уйдёт наверх при резолве.
      {
        const pend: any = entry.pending;
        if (pend.lastCancelCardId) {
          const tid = String(pend.lastCancelCardId);
          // Вес снимаемой отмены: Super Neigh 2, Neigh и Rewind по 1.
          const w = String((state.cards as any)[tid]?.instant_subtype) === 'super_neigh' ? 2 : 1;
          let moved = false;
          for (const pl of state.players) {
            const di = pl.discard.indexOf(tid);
            if (di !== -1) { pl.discard.splice(di, 1); moved = true; break; }
            const hi = pl.hand.indexOf(tid);
            if (hi !== -1) { pl.hand.splice(hi, 1); moved = true; break; }
          }
          if (moved) { const st: any = state; if (!st.deck) st.deck = []; st.deck.push(tid); }
          pend.cancelLevel = Math.max(0, (pend.cancelLevel || 0) - w);
          delete pend.lastCancelCardId;
          delete pend.lastCancelBy;
          pend.rewindPlayCancel = false;
        } else {
          pend.cancelLevel = (pend.cancelLevel || 0) + 1;
          pend.lastCancelCardId = instantId;
          pend.lastCancelBy = reactor.id;
          pend.rewindPlayCancel = true;
        }
      }
      // Rewind semantics: simply reset the timer window to full 10 seconds
      schedulePendingResolution(req.params.id, 10000);
      entry.logs.push({ t: Date.now(), type: 'react', playerId: reactor.id, details: { kind: 'rewind', instantCardId: instantId } });
      try {
        const io: any = (req.app as any).get('io');
        io?.to?.(`game:${req.params.id}`)?.emit?.('pending_update', entry.pending);
        io?.to?.(`game:${req.params.id}`)?.emit?.('logs_update', entry.logs.slice(-100));
      } catch {}
      res.json({ pending: entry.pending, state });
  });
}

/** POST /api/game/:id/react/super_neigh */
export async function reactSuperNeigh(gameId: string, body: any = {}, io?: any, transaction?: GameTransactionContext): Promise<RouteOutcome> {
  return runReaction(gameId, body, io, 'reactSuperNeigh', async (req: any, res: any) => {
      const entry = transaction?.entry ?? games.get(req.params.id);
      if (!entry) return res.status(404).json({ message: 'Game not found' });
      const { state } = entry;
      const pending: any = entry.pending;
      if (!pending || (pending.kind !== 'play' && pending.kind !== 'turn_start_effect' && pending.kind !== 'trigger_effect')) {
        return res.status(400).json({ message: 'No pending action to cancel' });
      }
      const by = req.body?.byPlayerId ? String(req.body.byPlayerId) : '';
      // Elusive Oceloticorn: запрещает другим игрокам играть Neigh-подобные карты
      if (by) {
        const blockedOwner = state.players.find(p => hasElusiveOceloticornInStable(state, p.id) && p.id !== by);
        if (blockedOwner) {
          return res.status(400).json({ message: 'Super-Neigh is blocked by Elusive Oceloticorn' });
        }
      }
      if (pending.uncounterable) {
        return res.status(400).json({ message: 'Uncounterable: reactions are disabled' });
      }
      const actorId = pending.actorId;
      let reactor = by ? state.players.find(p => p.id === by) || null : null;
      if (!reactor) reactor = state.players.find(p => p.id !== actorId) || null;
      if (!reactor) return res.status(400).json({ message: 'No opponent available to react' });
      // Запрет Objection: владелец, которому Ржание запрещено до конца хода, не может сыграть Super Neigh
      if (reactor.noNeighUntilEndOfTurn) return res.status(400).json({ message: 'Objection: Neigh is blocked for you until end of turn' });
      { const cr = canReact(state, pending, reactor.id, 'super_neigh'); if (!cr.allowed) return res.status(400).json({ message: cr.reason }); }
      // choose super_neigh instant
      let instantId = req.body?.instantCardId ? String(req.body.instantCardId) : '';
      if (instantId) {
        if (!reactor.hand.includes(instantId)) return res.status(400).json({ message: 'Instant not in reactor hand' });
        const c = state.cards[instantId] as any;
        if (!c || c.type !== 'instant' || String(c.instant_subtype) !== 'super_neigh') return res.status(400).json({ message: 'Provided card is not a super_neigh instant' });
      } else {
        const found = reactor.hand.find(cid => {
          const c = state.cards[cid] as any;
          return c && c.type === 'instant' && String(c.instant_subtype) === 'super_neigh';
        });
        if (!found) return res.status(400).json({ message: 'No super_neigh instant in hand to react' });
        instantId = found;
      }
      // consume
      const idx = reactor.hand.indexOf(instantId);
      reactor.hand.splice(idx, 1);
      reactor.discard.push(instantId);
      // Накопление веса отмены, как в reactNeigh: Super Neigh добавляет 2 поверх уже набранного
      const was = (entry.pending as any).cancelLevel || 0;
      entry.pending = { ...pending, cancelLevel: was + 2, lastCancelBy: reactor.id, lastCancelCardId: instantId } as any;
      schedulePendingResolution(req.params.id, 5000, transaction);
      entry.logs.push({ t: Date.now(), type: 'react', playerId: reactor.id, details: { kind: 'super_neigh', cancelLevel: (entry.pending as any).cancelLevel, instantCardId: instantId } });
      if (!transaction) {
        try {
          const io: any = (req.app as any).get('io');
          io?.to?.(`game:${req.params.id}`)?.emit?.('state_update', state);
          io?.to?.(`game:${req.params.id}`)?.emit?.('pending_update', entry.pending);
          io?.to?.(`game:${req.params.id}`)?.emit?.('logs_update', entry.logs.slice(-100));
        } catch {}
      }
      return res.json({ pending: entry.pending, state });
  });
}

/** POST /api/game/:id/react/frankencorn_intercept */
export async function reactFrankencornIntercept(gameId: string, body: any = {}, io?: any): Promise<RouteOutcome> {
  return runReaction(gameId, body, io, 'reactFrankencornIntercept', async (req: any, res: any) => {
      const entry = games.get(req.params.id);
      if (!entry) return res.status(404).json({ message: 'Game not found' });
      const { state } = entry;
      const pending: any = entry.pending;
      if (!pending || pending.kind !== 'play') {
        return res.status(400).json({ message: 'No pending play to intercept' });
      }
      const by = req.body?.byPlayerId ? String(req.body.byPlayerId) : '';
      if (!by) return res.status(400).json({ message: 'byPlayerId required' });
      const actorId = pending.actorId;
      if (by === actorId) return res.status(400).json({ message: 'Actor cannot use Frankencorn on own play' });
      const reactor = state.players.find(p => p.id === by);
      const actor = state.players.find(p => p.id === actorId);
      if (!reactor || !actor) return res.status(404).json({ message: 'Players not found' });
      // Найти Frankencorn в стойле реактора
      const frankId = reactor.stable.find(cid => {
        const c = state.cards[cid] as any;
        const name = String((c?.name || c?.Название || '')).toLowerCase();
        return name === 'frankencorn' || name.includes('frankencorn');
      });
      if (!frankId) return res.status(400).json({ message: 'Frankencorn not in stable' });
      // Пожертвовать Frankencorn: убрать из стойла и положить в сброс
      {
        const idx = reactor.stable.indexOf(frankId);
        if (idx !== -1) reactor.stable.splice(idx, 1);
        reactor.discard.push(frankId);
      }
      // Остановить карту актёра: забрать из его руки, добавить в руку реактора
      const playedId = String(pending.cardId);
      const ai = actor.hand.indexOf(playedId);
      if (ai !== -1) actor.hand.splice(ai, 1);
      reactor.hand.push(playedId);
      // Сбросить текущий pending (мы перехватили розыгрыш)
      entry.pending = null as any;
      // Немедленно разыграть карту от имени реактора
      try {
        const result = await (performPlayNow as any)(entry as any, reactor, req.params.id, playedId);
        if (!result || result.ok !== true) {
          return res.status(400).json({ message: result?.error || 'Failed to play captured card' });
        }
      } catch (e: any) {
        return res.status(500).json({ message: 'Exception while playing captured card', error: String(e?.message || e) });
      }
      // Логи и обновление клиентов
      entry.logs.push({ t: Date.now(), type: 'react', playerId: reactor.id, details: { kind: 'frankencorn_intercept', capturedCardId: playedId, sacrificed: frankId } });
      try {
        const io: any = (req.app as any).get('io');
        io?.to?.(`game:${req.params.id}`)?.emit?.('state_update', state);
        io?.to?.(`game:${req.params.id}`)?.emit?.('logs_update', entry.logs.slice(-100));
      } catch {}
      return res.json({ state });
  });
}

/** POST /api/game/:id/react/play_as_instant */
export async function reactPlayAsInstant(gameId: string, body: any = {}, io?: any): Promise<RouteOutcome> {
  return runReaction(gameId, body, io, 'reactPlayAsInstant', async (req: any, res: any) => {
      const entry = games.get(req.params.id);
      if (!entry) return res.status(404).json({ message: 'Game not found' });
      const { state } = entry;
      const pending: any = entry.pending;
      if (!pending || pending.kind !== 'play') {
        return res.status(400).json({ message: 'No pending play to react to' });
      }
      const by = req.body?.byPlayerId ? String(req.body.byPlayerId) : '';
      const cardId = req.body?.cardId ? String(req.body.cardId) : '';
      if (!by || !cardId) return res.status(400).json({ message: 'byPlayerId and cardId are required' });
      const actorId = pending.actorId;
      if (by === actorId) return res.status(400).json({ message: 'Actor cannot use play_as_instant on own play' });
      const reactor = state.players.find(p => p.id === by);
      if (!reactor) return res.status(404).json({ message: 'Reactor not found' });
      // verify card in reactor hand
      const idx = reactor.hand.indexOf(cardId);
      if (idx === -1) return res.status(400).json({ message: 'Card not in reactor hand' });
      const card = state.cards[cardId] as any;
      if (!card) return res.status(404).json({ message: 'Card not found' });
      const nameLower = String((card?.name || card?.Название || '')).toLowerCase();
      const allowed = card.can_be_played_as_instant === true || nameLower.includes('chronocorn');
      if (!allowed) return res.status(400).json({ message: 'Card cannot be played as instant' });
      try {
        // Снять карту из руки реактора перед розыгрышем (performPlayNow ожидает, что карта будет взята из руки)
        reactor.hand.splice(idx, 1);
        // Положим обратно в руку, если performPlayNow сам снимает? Здесь передадим напрямую — performPlayNow сам обработает зону
        reactor.hand.push(cardId);
        const result = await (performPlayNow as any)(entry as any, reactor, req.params.id, cardId);
        if (!result || result.ok !== true) {
          return res.status(400).json({ message: result?.error || 'Failed to play as instant' });
        }
      } catch (e: any) {
        return res.status(500).json({ message: 'Exception while play_as_instant', error: String(e?.message || e) });
      }
      // Лог и рассылка
      entry.logs.push({ t: Date.now(), type: 'react', playerId: reactor.id, details: { kind: 'play_as_instant', cardId } });
      try {
        const io: any = (req.app as any).get('io');
        io?.to?.(`game:${req.params.id}`)?.emit?.('state_update', state);
        io?.to?.(`game:${req.params.id}`)?.emit?.('logs_update', entry.logs.slice(-100));
      } catch {}
      return res.json({ state });
  });
}

/** POST /api/game/:id/react/shield */
export async function reactShield(gameId: string, body: any = {}, io?: any): Promise<RouteOutcome> {
  return runReaction(gameId, body, io, 'reactShield', async (req: any, res: any) => {
      const entry = games.get(req.params.id);
      if (!entry) return res.status(404).json({ message: 'Game not found' });
      const { state } = entry;
      const pending: any = entry.pending;
      if (!pending || (pending.kind !== 'play' && pending.kind !== 'turn_start_effect' && pending.kind !== 'trigger_effect')) {
        return res.status(400).json({ message: 'No pending action to shield' });
      }
      const by = req.body?.byPlayerId ? String(req.body.byPlayerId) : '';
      if (!by) return res.status(400).json({ message: 'byPlayerId required' });
      if (by !== pending.actorId) return res.status(400).json({ message: 'Only actor can shield their action' });
      const actor = state.players.find(p => p.id === by)!;
      let instantId = req.body?.instantCardId ? String(req.body.instantCardId) : '';
      if (instantId) {
        if (!actor.hand.includes(instantId)) return res.status(400).json({ message: 'Instant not in actor hand' });
        const c = state.cards[instantId] as any;
        if (!c || c.type !== 'instant' || String(c.instant_subtype) !== 'shield') return res.status(400).json({ message: 'Provided card is not a shield instant' });
      } else {
        const found = actor.hand.find(cid => {
          const c = state.cards[cid] as any;
          return c && c.type === 'instant' && String(c.instant_subtype) === 'shield';
        });
        if (!found) return res.status(400).json({ message: 'No shield instant in hand to react' });
        instantId = found;
      }
      { const cr = canReact(state, pending, by, 'shield'); if (!cr.allowed) return res.status(400).json({ message: cr.reason }); }
      // consume and apply
      const idx = actor.hand.indexOf(instantId);
      actor.hand.splice(idx, 1);
      actor.discard.push(instantId);
      entry.pending = { ...pending, uncounterable: true } as any;
      schedulePendingResolution(req.params.id, 5000);
      entry.logs.push({ t: Date.now(), type: 'react', playerId: actor.id, details: { kind: 'shield', instantCardId: instantId } });
      try {
        const io: any = (req.app as any).get('io');
        io?.to?.(`game:${req.params.id}`)?.emit?.('pending_update', entry.pending);
        io?.to?.(`game:${req.params.id}`)?.emit?.('logs_update', entry.logs.slice(-100));
      } catch {}
      return res.json({ pending: entry.pending, state });
  });
}

/** POST /api/game/:id/react/objection — Objection: сброс любой карты с руки отменяет последнее Ржание. */
export async function reactObjection(gameId: string, body: any = {}, io?: any): Promise<RouteOutcome> {
  return runReaction(gameId, body, io, 'reactObjection', async (req: any, res: any) => {
      const entry = games.get(req.params.id);
      if (!entry) return res.status(404).json({ message: 'Game not found' });
      const { state } = entry;
      const pending: any = entry.pending;
      if (!pending || (pending.kind !== 'play' && pending.kind !== 'turn_start_effect' && pending.kind !== 'trigger_effect')) {
        return res.status(400).json({ message: 'No pending action' });
      }
      if (!((pending.cancelLevel || 0) > 0) || !pending.lastCancelBy) {
        return res.status(400).json({ message: 'No Neigh to object to' });
      }
      const by = req.body?.byPlayerId ? String(req.body.byPlayerId) : '';
      if (!by) return res.status(400).json({ message: 'byPlayerId required' });
      const holder = state.players.find(p => p.id === by);
      if (!holder) return res.status(400).json({ message: 'Player not found' });
      if (by === pending.lastCancelBy) return res.status(400).json({ message: 'Cannot object to own Neigh' });
      const owner = state.players.find(p => p.id === pending.lastCancelBy);
      if (!owner) return res.status(400).json({ message: 'Neigh owner not found' });
      const objId = holder.hand.find(cid => {
        const c = state.cards[cid] as any;
        return c && c.name === 'Objection';
      });
      if (!objId) return res.status(400).json({ message: 'No Objection in hand to react' });
      // Цена: сброс любой карты с руки, кроме самой Objection
      const costId = req.body?.discardCardId ? String(req.body.discardCardId) : '';
      if (!costId || costId === objId || !holder.hand.includes(costId)) {
        return res.status(400).json({ message: 'discardCardId required: any other card from hand' });
      }
      // Возвращается именно отменившая карта (lastCancelCardId), а не верхняя Ржание в сбросе
      const neighId = String(pending.lastCancelCardId || '');
      if (!neighId || !owner.discard.includes(neighId)) return res.status(400).json({ message: 'Cancel card not found in owner discard' });
      { const cr = canReact(state, pending, by, 'objection'); if (!cr.allowed) return res.status(400).json({ message: cr.reason }); }
      // Списываем Objection и цену, Ржание возвращаем владельцу в руку
      holder.hand.splice(holder.hand.indexOf(objId), 1);
      holder.discard.push(objId);
      holder.hand.splice(holder.hand.indexOf(costId), 1);
      holder.discard.push(costId);
      owner.discard.splice(owner.discard.lastIndexOf(neighId), 1);
      owner.hand.push(neighId);
      owner.noNeighUntilEndOfTurn = true;
      const cancelWeight = String((state.cards[neighId] as any).instant_subtype) === 'super_neigh' ? 2 : 1;
      (entry.pending as any).cancelLevel = Math.max(0, ((entry.pending as any).cancelLevel || 0) - cancelWeight);
      entry.logs.push({ t: Date.now(), type: 'react', playerId: holder.id, details: { kind: 'objection', cancelLevel: (entry.pending as any).cancelLevel, instantCardId: objId, discardCardId: costId, returnedNeighId: neighId } });
      schedulePendingResolution(req.params.id, 5000);
      try {
        const io: any = (req.app as any).get('io');
        io?.to?.(`game:${req.params.id}`)?.emit?.('state_update', state);
        io?.to?.(`game:${req.params.id}`)?.emit?.('pending_update', entry.pending);
        io?.to?.(`game:${req.params.id}`)?.emit?.('logs_update', entry.logs.slice(-100));
      } catch {}
      return res.json({ pending: entry.pending, state });
  });
}

// Окно замены уничтожения/жертвы Архангелом (purpose 'archangel_prevent'). Отвечает владелец карты.
// cardId — владелец сбрасывает карту из руки, цель остаётся в стойле.
// null — отказ или таймаут: уничтожение проходит штатно (completeDeferredDestroy).
// Окно закрывается до продолжения.
export async function resolveArchangelWindow(gameId: string, pending: any, cardId: string | null, transaction?: GameTransactionContext): Promise<void> {
  const entry = transaction?.entry ?? games.get(gameId);
  if (!entry) return;
  const owner = entry.state.players.find((p) => p.id === pending.chooserId);
  const deferred = pending.deferred || null;
  closePending(entry, transaction);
  if (!owner) return;
  if (cardId) {
    const idx = owner.hand.indexOf(cardId);
    if (idx === -1) return;
    owner.hand.splice(idx, 1);
    owner.discard.push(cardId);
    entry.logs.push({ t: Date.now(), type: 'debug', details: { event: 'archangel_prevent', decision: 'replace', chooserId: owner.id, cardId, replacerId: pending.sourceCardId ?? null, targetCardId: deferred?.cardId ?? null } } as any);
    return;
  }
  if (!deferred) return;
  entry.logs.push({ t: Date.now(), type: 'debug', details: { event: 'archangel_prevent', decision: 'decline', chooserId: owner.id, targetCardId: deferred.cardId, kind: deferred.kind } } as any);
  const { ctx } = ctxFor(gameId, transaction)!;
  await completeDeferredDestroy(ctx, owner, deferred.zone, deferred.cardId, deferred.kind);
}

/** POST /api/game/:id/resolvePending */
// Завершение окна await_choice: защитник сбрасывает выбранную карту, затем цепочка force_discard продолжается.
// Окно снимаем до продолжения, иначе новое окно упрётся в «уже открыто» (requestChoice).
export function finishAwaitChoice(gameId: string, pending: any, cardId: string, chosenByPlayer: boolean, transaction?: GameTransactionContext): void {
  const entry = transaction?.entry ?? games.get(gameId);
  if (!entry) return;
  const chooser = entry.state.players.find((p) => p.id === pending.chooserId);
  if (!chooser) return;
  const idx = chooser.hand.indexOf(cardId);
  if (idx === -1) return;
  chooser.hand.splice(idx, 1);
  chooser.discard.push(cardId);
  const { ctx } = ctxFor(gameId, transaction)!;
  entry.logs.push({ t: Date.now(), type: 'debug', details: { event: 'force_discard', chooserId: chooser.id, cardId, chosenByPlayer, remaining: pending.remaining } } as any);
  closePending(entry, transaction);
  if (pending.purpose === 'hand_limit') {
    maybeInterceptMagicToHand(ctx, chooser, cardId);
    // BUG-01: самосброс по лимиту. Рука > лимита — окно переоткрываем, иначе завершаем ход.
    const limitNow = currentHandLimit(entry.state, chooser);
    if (chooser.hand.length > limitNow) {
      openHandLimitWindow(gameId, chooser, limitNow, transaction);
    } else {
      finishTurn(gameId, entry, chooser, 0, transaction);
    }
    return;
  }
  const owner = entry.state.players.find((p) => p.id === pending.actorId);
  const left = Number(pending.remaining) || 0;
  if (owner && left > 0) {
    // При продолжении повторно учитываем текущий слот выбора; уже выбравшие игроки пропускаются через done.
    (ctx as any).currentSourceId = pending.sourceCardId ?? undefined;
    try {
      executeForceDiscard(ctx, owner, left + 1, [...(pending.done || []), chooser.id]);
    } finally {
      (ctx as any).currentSourceId = undefined;
    }
  }
  maybeInterceptMagicToHand(ctx, chooser, cardId);
}

export async function resolvePendingNow(gameId: string, body: any = {}, io?: any): Promise<RouteOutcome> {
  let rejectedOutcome: RouteOutcome | null = null;
  try {
    return await runGameTransaction(gameId, async (_working, tx) => {
      const outcome = await runReaction(
    gameId, body, io, 'resolvePendingNow', async (req: any, res: any) => {
      const transaction = tx;
      let entry = transaction.entry;
      if (!entry) return res.status(404).json({ message: 'Game not found' });
      let state = entry.state;
      let pending = entry.pending;
      if (!pending || (pending.kind !== 'play' && pending.kind !== 'turn_start_effect' && pending.kind !== 'trigger_effect' && (pending as any).kind !== 'await_choice')) return res.status(400).json({ message: 'Nothing pending', code: 'nothing_pending' });
      // Окно реакции закрывает только его актор: посторонний не должен закрывать чужое окно
      // и тем лишать соперников права сыграть Neigh (дефект класса #50, путь resolve_pending).
      // Socket-путь всегда передаёт byPlayerId и требует его (handlers.ts, событие resolve_pending).
      // Условие ниже остаётся условным ради вызовов без абонента: REST-маршрут
      // POST /api/game/:id/resolvePending и авторезолв в тестах приходят без byPlayerId.
      const byPlayerId = req.body?.byPlayerId ? String(req.body.byPlayerId) : '';
      // Для await_choice отвечает защитник (chooserId), для остальных окон — актор.
      const windowOwner = (pending as any).kind === 'await_choice' ? (pending as any).chooserId : (pending as any).actorId;
      if ((pending.kind === 'trigger_effect' && (pending as any).optional && req.body?.confirm === true && !byPlayerId)
        || (byPlayerId && windowOwner && String(windowOwner) !== byPlayerId)) {
        return res.status(400).json({ message: 'Not your reaction window', code: 'BAD_REQUEST' });
      }
      // Проверяем отказы до claim, чтобы ошибочный ввод не переводил окно в resolving.
      if (pending && (pending as any).kind === 'play') {
        const actor = state.players.find((p) => p.id === (pending as any).actorId)!;
        if (state.turn.currentPlayerId !== actor.id || state.turn.phase !== 'action') {
          return res.status(400).json({ message: 'Not actor turn/phase', code: 'WRONG_PHASE' });
        }
      }
      if ((pending as any).kind === 'await_choice' && !(
        (pending as any).purpose === 'archangel_prevent' && req.body?.decline === true
      )) {
        const chooser = state.players.find((p) => p.id === (pending as any).chooserId);
        const chosenId = String(req.body?.cardId || '');
        if (!chooser || !chosenId || !chooser.hand.includes(chosenId) || !((pending as any).options || []).includes(chosenId)) {
          return res.status(400).json({ message: 'Card not in chooser hand', code: 'CARD_NOT_IN_HAND' });
        }
      }
      if ((pending as any).status === 'resolving') return res.status(409).json({ message: 'Pending window is stale or already claimed', code: 'stale_pending' });
      if (pending.kind === 'play') {
        const actor = state.players.find((p) => p.id === pending.actorId)!;
        if ((pending as any).cancelLevel && (pending as any).cancelLevel > 0) {
          resolveCancelledPlay(state, pending as any);
          closePending(entry, transaction);
        } else {
          const result = await performPlayNow(entry as any, actor, req.params.id, (pending as any).cardId, transaction);
          if (!result.ok) return res.status(400).json({ message: result.error, code: 'BAD_REQUEST' });
          // Не затираем окно, открытое внутри эффекта (await_choice).
          if (entry.pending === pending) closePending(entry, transaction);
        }
      } else if (pending.kind === 'turn_start_effect') {
        // для тестов — ручное досрочное резолвинг окно начала хода
        if ((pending as any).cancelLevel && (pending as any).cancelLevel > 0) {
          entry.logs.push({ t: Date.now(), type: 'react', playerId: (pending as any).lastCancelBy, details: { kind: 'cancel', window: 'turn_start_effect' } });
          closePending(entry, transaction);
        } else {
          const actor = state.players.find(p => p.id === (pending as any).actorId)!;
          const { ctx } = ctxFor(req.params.id, transaction)!;
          const card = state.cards[(pending as any).sourceCardId] as any;
          const eff = ((card?.effects as any[]) || [])[Number((pending as any).effectIdx)] as any;
          if ((pending as any).intercept?.receiverPlayerId) {
            (ctx as any).selectedPlayers = { [(pending as any).sourceCardId]: (pending as any).intercept.receiverPlayerId } as any;
          }
          if ((pending as any).preventEffects) {
            (ctx as any).preventEffects = (pending as any).preventEffects;
          }
          if ((pending as any).ignoreTargets) {
            (ctx as any).ignoreTargets = (pending as any).ignoreTargets;
          }
          // Диагностическое логирование перед resolveEffect (turn_start_effect)
          try {
            entry.logs.push({
              t: Date.now(),
              type: 'debug',
              details: {
                where: 'resolvePending.turn_start_effect',
                actorId: (pending as any).actorId,
                sourceCardId: (pending as any).sourceCardId,
                effectIdx: (pending as any).effectIdx,
                intercept: (pending as any).intercept || null,
                preventEffects: (pending as any).preventEffects || null,
                ignoreTargets: (pending as any).ignoreTargets || null,
              }
            });
          } catch {}
          if (eff) await resolveEffect(ctx, actor, (pending as any).sourceCardId, eff);
          closePending(entry, transaction);
        }
      } else if (pending.kind === 'trigger_effect') {
        if ((pending as any).cancelLevel && (pending as any).cancelLevel > 0) {
          entry.logs.push({ t: Date.now(), type: 'react', playerId: (pending as any).lastCancelBy, details: { kind: 'cancel', window: 'trigger_effect' } });
          closePending(entry, transaction);
        } else if ((pending as any).optional === true) {
          // V7-4: optional-реакция (on_opponent_*): исполнение только при явном confirm:true от владельца окна,
          // иначе (skip/таймаут/без confirm) — отказ без исполнения.
          const ownerP = state.players.find(p => p.id === (pending as any).actorId)!;
          if (req.body?.confirm === true) {
            const ctxP = ctxFor(req.params.id, transaction)!.ctx;
            const cardP = state.cards[(pending as any).sourceCardId] as any;
            const effP = ((cardP?.effects as any[]) || [])[Number((pending as any).effectIdx)] as any;
            if ((pending as any).intercept?.receiverPlayerId) {
              (ctxP as any).selectedPlayers = { [(pending as any).sourceCardId]: (pending as any).intercept.receiverPlayerId } as any;
            }
            if ((pending as any).preventEffects) (ctxP as any).preventEffects = (pending as any).preventEffects;
            if ((pending as any).ignoreTargets) (ctxP as any).ignoreTargets = (pending as any).ignoreTargets;
            if (entry.continuation) {
              (ctxP as any).continuationPrefix = parseEnvelope(JSON.stringify(entry.continuation)).frames;
            }
            if (effP) {
              const isDirectDrawCancel = (action: any) => action.kind === 'cancel'
                && (action.targets?.scope ?? action.target?.scope) === 'stack';
              const cancelsDraw = (pending as any).trigger === 'on_opponent_would_draw'
                && (entry as any).deferredDraw && effP.actions?.some(isDirectDrawCancel);
              if (cancelsDraw) (entry as any).deferredDraw.canceled = true;
              // Прямой cancel стека обрабатывается здесь, а остальные действия — исполнителем.
              const effectToResolve = cancelsDraw
                ? { ...effP, actions: effP.actions.filter((action: any) => !isDirectDrawCancel(action)) }
                : effP;
              await resolveEffect(ctxP, ownerP, (pending as any).sourceCardId, effectToResolve);
            }
          } else {
            entry.logs.push({ t: Date.now(), type: 'debug', details: { where: 'resolvePending.trigger_effect', event: 'optional_declined', sourceCardId: (pending as any).sourceCardId } });
          }
          closePending(entry, transaction);
        } else {
          const actor = state.players.find(p => p.id === (pending as any).actorId)!;
          const ctx = ctxFor(req.params.id, transaction)!.ctx;
          if ((pending as any).intercept?.receiverPlayerId) {
            (ctx as any).selectedPlayers = { [(pending as any).sourceCardId]: (pending as any).intercept.receiverPlayerId } as any;
          }
          if ((pending as any).redirects?.toTargetId) {
            (ctx as any).selectedTargets = { [(pending as any).sourceCardId]: [ (pending as any).redirects.toTargetId ] } as any;
          }
          if ((pending as any).preventEffects) {
            (ctx as any).preventEffects = (pending as any).preventEffects;
          }
          if ((pending as any).ignoreTargets) {
            (ctx as any).ignoreTargets = (pending as any).ignoreTargets;
          }
          if (entry.continuation) {
            (ctx as any).continuationPrefix = parseEnvelope(JSON.stringify(entry.continuation)).frames;
          }
          const card = state.cards[(pending as any).sourceCardId] as any;
          const eff = ((card?.effects as any[]) || [])[Number((pending as any).effectIdx)] as any;
          // Диагностическое логирование перед resolveEffect (trigger_effect)
          try {
            entry.logs.push({
              t: Date.now(),
              type: 'debug',
              details: {
                where: 'resolvePending.trigger_effect',
                actorId: (pending as any).actorId,
                sourceCardId: (pending as any).sourceCardId,
                effectIdx: (pending as any).effectIdx,
                redirects: (pending as any).redirects || null,
                intercept: (pending as any).intercept || null,
                preventEffects: (pending as any).preventEffects || null,
                ignoreTargets: (pending as any).ignoreTargets || null,
              }
            });
          } catch {}
          if (eff) await resolveEffect(ctx, actor, (pending as any).sourceCardId, eff);
          closePending(entry, transaction);
        }
      } else if ((pending as any).kind === 'await_choice') {
        // Окно выбора защитника: отвечает chooser, карта обязана лежать в его руке и среди options.
        const chooser = state.players.find((p) => p.id === (pending as any).chooserId);
        if ((pending as any).purpose === 'archangel_prevent') {
          // Замена уничтожения (Архангел): отказ (decline) или выбор карты. Без ответа окно ждёт.
          if (req.body?.decline === true) {
          await resolveArchangelWindow(req.params.id, pending as any, null, transaction);
          } else {
            const chosenId = String(req.body?.cardId || '');
          await resolveArchangelWindow(req.params.id, pending as any, chosenId, transaction);
          }
        } else {
          const chosenId = String(req.body?.cardId || '');
          finishAwaitChoice(req.params.id, pending as any, chosenId, true, transaction);
        }
      }
      openNextQueuedReaction(req.params.id, transaction);
      if (!entry.pending && entry.continuation) await resumeEffectDrawContinuation(req.params.id, transaction!);
      await resumeDeferredDraw(req.params.id, transaction);
      if (entry.pending) res.json({ state: entry.state, pending: entry.pending });
      else res.json(entry.state);
      transaction!.stagePublish(committed => {
        io?.to?.(`game:${req.params.id}`)?.emit?.('state_update', committed.state);
        io?.to?.(`game:${req.params.id}`)?.emit?.('pending_update', committed.pending || null);
        io?.to?.(`game:${req.params.id}`)?.emit?.('logs_update', committed.logs.slice(-100));
      });
      }, tx);
      if (!outcome.ok) {
        rejectedOutcome = outcome;
        throw new Error('Pending resolution rejected');
      }
      return outcome;
    });
  } catch (e: any) {
    if (rejectedOutcome) return rejectedOutcome;
    console.error('[resolvePendingNow]', e);
    return { ok: false, http: 500, body: { message: String((e && e.message) || e), where: 'resolvePendingNow' } };
  }
}
