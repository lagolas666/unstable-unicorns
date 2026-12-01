import {
  commitGameEntry,
  GameEntry,
  getGame,
  getGameGeneration,
  games,
  Pending,
} from '../gameStore';
import { EventBus, GameEvent } from './events';

type Lock = { tail: Promise<void>; generation: number; active: boolean };
const locks = new Map<string, Lock>();
let nextPendingId = 1;

export type PendingClaim = {
  gameId: string;
  pendingId: string;
  revision: number;
};

export type PendingClaimResult =
  | { claimed: true; entry: GameEntry; lease: number }
  | { claimed: false; reason: 'stale_pending' };

/** Контекст доступен только на время operation и никогда не ссылается на live entry. */
export type GameTransactionContext = {
  gameId: string;
  entry: GameEntry;
  stageCommitEffect(effect: (committed: GameEntry) => void): void;
  stagePublish(effect: (committed: GameEntry) => void): void;
  stageTimerSchedule(effect: (committed: GameEntry) => void): void;
  stageTimerCancel(effect: (committed: GameEntry) => void): void;
};

/** Ошибка конкурентного replace/delete или устаревшего pending resolve. */
export class StalePendingError extends Error {
  readonly status = 409;
  readonly code = 'stale_pending';

  constructor() {
    super('Pending window is stale or already claimed');
    this.name = 'StalePendingError';
  }
}

function lockFor(gameId: string): Lock {
  let lock = locks.get(gameId);
  if (!lock) {
    lock = { tail: Promise.resolve(), generation: getGameGeneration(gameId), active: false };
    locks.set(gameId, lock);
  }
  return lock;
}

async function withGameLock<T>(gameId: string, operation: () => Promise<T> | T): Promise<T> {
  const lock = lockFor(gameId);
  const previous = lock.tail;
  let unlock!: () => void;
  const current = new Promise<void>(resolve => { unlock = resolve; });
  lock.tail = current;
  await previous;
  lock.active = true;
  try {
    const generation = getGameGeneration(gameId);
    if (generation !== lock.generation) lock.generation = generation;
    return await operation();
  } finally {
    lock.active = false;
    unlock();
    if (lock.tail === current) locks.delete(gameId);
  }
}

/** Возвращает true, пока работа над игрой удерживает coordinator lock. */
export function isGameTransactionActive(gameId: string): boolean {
  return locks.get(gameId)?.active ?? false;
}

export function createPendingIdentity<T extends Pending>(pending: T, revision: number): T {
  if (!pending) return pending;
  const identified = pending as Exclude<T, null> & { pendingId?: string; revision?: number; status?: 'open' | 'resolving' };
  if (!identified.pendingId) identified.pendingId = `pending-${Date.now().toString(36)}-${(nextPendingId++).toString(36)}`;
  identified.revision = revision;
  if (!identified.status) identified.status = 'open';
  return pending;
}

/**
 * Per-game сериализация рабочей копии. Operation не должна сохранять ссылки на live entry.
 * Commit выполняется только если entry и generation не изменились; публикация идёт после commit.
 */
export async function runGameTransaction<T>(
  gameId: string,
  operation: (entry: GameEntry, context: GameTransactionContext) => Promise<T> | T,
): Promise<T> {
  return withGameLock(gameId, async () => {
    const live = getGame(gameId);
    if (!live) throw new Error(`Game not found: ${gameId}`);
    const generation = getGameGeneration(gameId);
    const events: GameEvent[] = [];
    const commitEffects: Array<() => void> = [];
    const publishEffects: Array<() => void> = [];
    let operationActive = true;
    const bus = new EventBus();
    bus.emit = event => { events.push(event); };
    const revision = live.revision ?? 0;
    const work: GameEntry = {
      ...structuredClone({
        state: live.state,
        pending: live.pending,
        pendingQueue: live.pendingQueue,
        continuation: live.continuation,
        deferredDraw: (live as any).deferredDraw,
        logs: live.logs,
      }),
      bus,
      pendingTimeout: live.pendingTimeout,
      revision,
    };
    let committed!: GameEntry;
    const context: GameTransactionContext = {
      gameId,
      entry: work,
      stageCommitEffect: effect => {
        if (!operationActive) throw new Error('Cannot stage a commit effect outside the transaction operation');
        commitEffects.push(() => effect(committed));
      },
      stagePublish: effect => {
        if (!operationActive) throw new Error('Cannot stage publication outside the transaction operation');
        publishEffects.push(() => effect(committed));
      },
      stageTimerSchedule: effect => {
        if (!operationActive) throw new Error('Cannot stage a timer outside the transaction operation');
        commitEffects.push(() => effect(committed));
      },
      stageTimerCancel: effect => {
        if (!operationActive) throw new Error('Cannot stage a timer cancellation outside the transaction operation');
        commitEffects.push(() => effect(committed));
      },
    };
    let result: T;
    try {
      result = await operation(work, context);
    } finally {
      operationActive = false;
    }
    if (getGame(gameId) !== live || getGameGeneration(gameId) !== generation) {
      throw new StalePendingError();
    }
    const nextRevision = revision + 1;
    committed = {
      ...work,
      revision: nextRevision,
      pending: work.pending ? createPendingIdentity(work.pending, nextRevision) : null,
      bus: live.bus,
      pendingTimeout: work.pendingTimeout,
    };
    if (!commitGameEntry(gameId, live, generation, committed)) throw new StalePendingError();
    // Побочные эффекты (например, смена pending-таймера) выполняются только после установки entry.
    for (const effect of commitEffects) {
      try {
        effect();
      } catch {
        // Commit уже состоялся; сбой внешнего эффекта не откатывает состояние игры.
      }
    }
    for (const event of events) {
      try {
        live.bus.emit(event);
      } catch {
        // Ошибка listener после commit не отменяет уже сохранённое состояние.
      }
    }
    for (const publish of publishEffects) {
      try {
        publish();
      } catch {
        // Ошибка публикации после commit не откатывает уже сохранённое состояние.
      }
    }
    return result;
  });
}

/** Claim-ит pending под тем же game lock, чтобы manual и timeout имели одного победителя. */
export async function claimPending(claim: PendingClaim): Promise<PendingClaimResult> {
  return withGameLock(claim.gameId, () => {
    const live = getGame(claim.gameId);
    if (!live || !live.pending) return { claimed: false, reason: 'stale_pending' };
    const pending = live.pending as Exclude<Pending, null> & {
      pendingId?: string;
      revision?: number;
      status?: 'open' | 'resolving';
    };
    const entryRevision = live.revision ?? 0;
    if (
      pending.pendingId !== claim.pendingId ||
      pending.revision !== claim.revision ||
      entryRevision !== claim.revision ||
      pending.status !== 'open'
    ) return { claimed: false, reason: 'stale_pending' };
    const generation = getGameGeneration(claim.gameId);
    const claimedPending = { ...pending, status: 'resolving' as const } as Pending;
    const claimedEntry: GameEntry = { ...live, pending: claimedPending, revision: entryRevision };
    if (!commitGameEntry(claim.gameId, live, generation, claimedEntry)) {
      return { claimed: false, reason: 'stale_pending' };
    }
    return { claimed: true, entry: claimedEntry, lease: getGameGeneration(claim.gameId) };
  });
}

/** Выбрасывает HTTP-совместимую ошибку для stale manual resolve. */
export async function requirePendingClaim(claim: PendingClaim): Promise<PendingClaimResult & { claimed: true }> {
  const result = await claimPending(claim);
  if (!result.claimed) throw new StalePendingError();
  return result;
}

/** Pending lease действителен только пока entry и generation совпадают. */
export function isCurrentPendingLease(gameId: string, pendingId: string, revision: number, lease: number): boolean {
  const entry = games.get(gameId);
  if (!entry || getGameGeneration(gameId) !== lease || (entry.revision ?? 0) !== revision || !entry.pending) return false;
  const pending = entry.pending as Exclude<Pending, null> & { pendingId?: string; revision?: number; status?: string };
  return pending.pendingId === pendingId && pending.revision === revision && pending.status === 'resolving';
}
