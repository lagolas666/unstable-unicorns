// Хранилище игр и типы pending-состояния для полного движка.
// Задача 6b: вынесено из routes/game.ts, чтобы REST и socket работали с одним и тем же Map.
// ВНИМАНИЕ: объект games экспортируется целиком (не обёртка), чтобы 37 обращений в routes/game.ts
// остались без изменений.

import { GameState } from './engine/state';
import { EventBus } from './engine/events';
import { TurnStartPrompt } from './engine/executor';

// Запись журнала игры (структурно совпадает с LogEntry в routes/game.ts)
export type LogEntry = { t: number; type: 'draw' | 'play' | 'end' | 'react' | 'discard' | 'turn_start_effect' | 'trigger_effect' | 'debug'; playerId?: string; details?: any };

export type PendingPlayCore = { kind: 'play'; actorId: string; cardId: string; expiresAt?: number; uncounterable?: boolean };
export type PendingPrompt = { kind: 'prompt'; actorId: string; prompts: TurnStartPrompt[] };
export type PendingPlay = (PendingPlayCore & {
  redirects?: { toTargetId?: string };
  intercept?: { receiverPlayerId?: string };
  cancelLevel?: number;
  lastCancelBy?: string;
  hypnorog?: { cancel?: boolean; by?: string; discardCardId?: string };
}) | null;
export type PendingTurnStartEffect = {
  kind: 'turn_start_effect';
  actorId: string; // current player (whose start-of-turn effect it is)
  sourceCardId: string;
  effectIdx: number;
  expiresAt?: number;
  uncounterable?: boolean;
  // сохранение предварительно выбранных целей/получателя (если UI передал)
  preTargets?: string[];
  preTargetPlayerId?: string;
  hypnorog?: { cancel?: boolean; by?: string; discardCardId?: string };
} | null;
export type PendingTriggerEffect = {
  kind: 'trigger_effect';
  trigger: 'when_destroyed' | 'when_enters';
  actorId: string;
  sourceCardId: string;
  effectIdx: number;
  expiresAt?: number;
  uncounterable?: boolean;
  allow_intercept?: boolean;
  // сохранение предварительно выбранных целей/получателя (если UI или executor передал)
  preTargets?: string[];
  preTargetPlayerId?: string;
  redirects?: { toTargetId?: string };
  intercept?: { receiverPlayerId?: string };
  cancelLevel?: number;
  lastCancelBy?: string;
  hypnorog?: { cancel?: boolean; by?: string; discardCardId?: string };
} | null;
export type Pending = ((PendingPlay | PendingPrompt | PendingTurnStartEffect | PendingTriggerEffect) & {
  /** Уникальный идентификатор pending-окна для coordinator claim. */
  pendingId?: string;
  /** Версия entry, к которой относится pending-окно. */
  revision?: number;
  /** Устанавливается атомарным manual/timeout claim. */
  status?: 'open' | 'resolving';
}) | null;

// V7-4: реакция on_opponent_*, ожидающая открытия, пока владелец другого trigger_effect-окна
// отвечает. Порядок очереди = порядок скана стабильов в dispatchTrigger (data-driven).
export type QueuedReaction = {
  trigger: string;
  actorId: string;
  sourceCardId: string;
  effectIdx: number;
  uncounterable?: boolean;
  allow_intercept?: boolean;
  optional?: boolean;
};

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type ContinuationEnvelope = { version: 1; frames: JsonValue[] };

// Полное состояние одной игры в памяти процесса
export type GameEntry = {
  state: GameState;
  bus: EventBus;
  logs: LogEntry[];
  pending: Pending;
  pendingTimeout?: any;
  pendingQueue?: QueuedReaction[];
  continuation?: ContinuationEnvelope;
  /** Версия содержимого entry; увеличивается при coordinator commit. */
  revision?: number;
};

const generations = new Map<string, number>();
const nextGeneration = (gameId: string): void => {
  generations.set(gameId, (generations.get(gameId) ?? 0) + 1);
};

class VersionedGamesMap extends Map<string, GameEntry> {
  override set(gameId: string, entry: GameEntry): this {
    nextGeneration(gameId);
    return super.set(gameId, entry);
  }

  override delete(gameId: string): boolean {
    const deleted = super.delete(gameId);
    if (deleted) nextGeneration(gameId);
    return deleted;
  }

  override clear(): void {
    const gameIds = [...this.keys()];
    super.clear();
    for (const gameId of gameIds) nextGeneration(gameId);
  }

  /** Замена содержимого под lock без инвалидации собственной coordinator lease. */
  commit(gameId: string, expected: GameEntry, generation: number, entry: GameEntry): boolean {
    if (this.get(gameId) !== expected || getGameGeneration(gameId) !== generation) return false;
    super.set(gameId, entry);
    return true;
  }
}

// Единственное хранилище игр. Общий объект для REST-роутов и socket-слоя.
// Существующие set/delete/clear отслеживают generation coordinator.
export const games = new VersionedGamesMap();

/** Generation меняется при внешнем replace/delete, включая прямые вызовы games.set/delete. */
export function getGameGeneration(gameId: string): number {
  return generations.get(gameId) ?? 0;
}

/** Атомарная проверка lease и запись coordinator working copy. */
export function commitGameEntry(gameId: string, expected: GameEntry, generation: number, entry: GameEntry): boolean {
  return games.commit(gameId, expected, generation, entry);
}

// --- Тонкие accessors для socket-слоя: чтобы он не зависел от формы Map ---

/** Получить игру по id (или undefined, если игры нет). */
export function getGame(gameId: string): GameEntry | undefined {
  return games.get(gameId);
}

/** Сохранить игру по id. */
export function setGame(gameId: string, entry: GameEntry): void {
  games.set(gameId, entry);
}

/** Проверить наличие игры. */
export function hasGame(gameId: string): boolean {
  return games.has(gameId);
}

/** Удалить игру и снять её таймер, чтобы не текли хэндлы. */
export function deleteGame(gameId: string): boolean {
  const entry = games.get(gameId);
  if (!entry) return false;
  if (entry.pendingTimeout) {
    try { clearTimeout(entry.pendingTimeout); } catch { /* таймер уже снят */ }
  }
  return games.delete(gameId);
}

/** Список живых игр (только для отладки и админки). */
export function listGames(): { gameId: string; players: number; pendingKind: string | null }[] {
  const out: { gameId: string; players: number; pendingKind: string | null }[] = [];
  for (const [gameId, entry] of games.entries()) {
    out.push({
      gameId,
      players: entry.state?.players?.length ?? 0,
      pendingKind: entry.pending ? (entry.pending as any).kind ?? null : null,
    });
  }
  return out;
}

/** Тип доступа к хранилищу — для socket-обработчиков. */
export type GamesMap = Map<string, GameEntry>;
