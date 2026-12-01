import type { GameState } from './state';

/** Runtime stages used by the server-authoritative game state machine. */
export type GameFlowStage =
  | 'waiting_players'
  | 'active_turn'
  | 'playing_card'
  | 'resolving_effect'
  | 'reaction_window'
  | 'passing_turn'
  | 'finished';

export type GameFlowEvent =
  | 'players_ready'
  | 'card_play_started'
  | 'effect_resolution_started'
  | 'reaction_window_opened'
  | 'reaction_resolved'
  | 'effect_resolution_completed'
  | 'card_play_completed'
  | 'turn_passing'
  | 'turn_passed'
  | 'game_finished';

export interface GameFlow {
  stage: GameFlowStage;
  activePlayerId: string | null;
  /** Incremented when a logical play/effect/reaction unit starts, for duplicate-resolve guards. */
  operationId: number;
  /** The currently resolving step, if any. */
  step: number | null;
  /** Operation ids that have reached a terminal resolution state. */
  resolvedOperationIds: number[];
}

export type PlaytestMvpEffectStep =
  | { kind: 'move_card'; from: 'hand'; to: 'stable'; owner: 'active_player' }
  | { kind: 'check_win' };

/** Explicit, ordered effect program for the only playable action card in the MVP. */
export const PLAYTEST_MVP_EFFECTS: Readonly<Record<string, readonly PlaytestMvpEffectStep[]>> = {
  basic_unicorn: [
    { kind: 'move_card', from: 'hand', to: 'stable', owner: 'active_player' },
    { kind: 'check_win' },
  ],
};

const transitions: Record<GameFlowStage, Partial<Record<GameFlowEvent, GameFlowStage>>> = {
  waiting_players: { players_ready: 'active_turn', game_finished: 'finished' },
  active_turn: { card_play_started: 'playing_card', turn_passing: 'passing_turn', game_finished: 'finished' },
  playing_card: { effect_resolution_started: 'resolving_effect', card_play_completed: 'active_turn', game_finished: 'finished' },
  resolving_effect: { reaction_window_opened: 'reaction_window', effect_resolution_completed: 'playing_card', game_finished: 'finished' },
  reaction_window: { reaction_resolved: 'resolving_effect', game_finished: 'finished' },
  passing_turn: { turn_passed: 'active_turn', game_finished: 'finished' },
  finished: {},
};

export function createGameFlow(stage: GameFlowStage, activePlayerId: string | null): GameFlow {
  return { stage, activePlayerId, operationId: 0, step: null, resolvedOperationIds: [] };
}

/**
 * Apply one legal FSM edge. Player identity is checked against authoritative game state,
 * never inferred from a client-provided phase or pending payload.
 */
export function transitionGameFlow(
  state: GameState,
  event: GameFlowEvent,
  actorId?: string,
): GameFlow {
  const flow = state.flow;
  if (!flow) throw new Error('Game flow is not initialized');
  const nextStage = transitions[flow.stage]?.[event];
  if (!nextStage) throw new Error(`Illegal game flow transition: ${flow.stage} -> ${event}`);
  if (actorId && flow.activePlayerId && actorId !== flow.activePlayerId) {
    throw new Error('Game flow actor is not the active player');
  }

  if (event === 'card_play_started') {
    if (flow.operationId >= Number.MAX_SAFE_INTEGER) throw new Error('Game flow operation id exhausted');
    flow.operationId += 1;
    flow.step = 0;
  } else if (event === 'effect_resolution_started') {
    if (flow.operationId <= 0 || flow.resolvedOperationIds.includes(flow.operationId)) {
      throw new Error('Game flow operation was already resolved');
    }
    flow.step = 0;
  } else if (event === 'reaction_resolved') {
    if (flow.operationId <= 0 || flow.resolvedOperationIds.includes(flow.operationId)) {
      throw new Error('Game flow operation was already resolved');
    }
  } else if (event === 'effect_resolution_completed' || event === 'card_play_completed') {
    if (flow.operationId <= 0 || flow.resolvedOperationIds.includes(flow.operationId)) {
      throw new Error('Game flow operation was already resolved');
    }
    if (event === 'card_play_completed') {
      flow.resolvedOperationIds.push(flow.operationId);
      flow.step = null;
    } else {
      flow.step = null;
    }
  }

  flow.stage = nextStage;
  if (event === 'turn_passed' || event === 'players_ready') flow.activePlayerId = state.turn.currentPlayerId;
  if (event === 'game_finished') flow.activePlayerId = null;
  return flow;
}

/** Selected playtest-MVP cards: Basic Unicorns with no gameplay effects. */
export function isPlaytestMvpBasicCard(card: any): boolean {
  return !!card
    && String(card.type) === 'basic_unicorn'
    && (!Array.isArray(card.effects) || card.effects.length === 0)
    && (!card.play_requirements || (
      (!Array.isArray(card.play_requirements.conditions) || card.play_requirements.conditions.length === 0)
      && (!Array.isArray(card.play_requirements.costs) || card.play_requirements.costs.length === 0)
    ));
}

/** Baby cards are only eligible for the initial Nursery deal, never as played actions. */
export function isPlaytestMvpNurseryCard(card: any): boolean {
  return !!card
    && String(card.type) === 'baby_unicorn'
    && String(card.source_zone) === 'nursery_only'
    && (!Array.isArray(card.effects) || card.effects.length === 0);
}

export function isPlaytestMvpDeckCopy(card: any): boolean {
  if (!card || card.active === false) return false;
  const count = card.deck_count === undefined || card.deck_count === null ? 1 : Number(card.deck_count);
  return Number.isFinite(count) && Math.floor(count) > 0;
}

export function isPlaytestMvpState(state: GameState): boolean {
  return state.ruleset === 'playtest_mvp';
}

/** Advance only the expected sequential instruction; replay/out-of-order steps are rejected. */
export function advanceGameFlowStep(state: GameState, operationId: number, step: number): void {
  const flow = state.flow;
  if (!flow || flow.stage !== 'resolving_effect' || flow.operationId !== operationId
    || flow.resolvedOperationIds.includes(operationId) || flow.step !== step) {
    throw new Error('Game flow effect step is stale or already resolved');
  }
  flow.step = step + 1;
}
