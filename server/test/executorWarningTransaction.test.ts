import { EventBus } from '../src/engine/events';
import { resolveActions } from '../src/engine/executor';
import { runGameTransaction } from '../src/engine/gameTransaction';
import { GameEntry, games } from '../src/gameStore';
import { baseTurn, gameState, player } from './helpers/state';

const GAME_ID = 'executor-warning-rollback';
const ACTOR = 'executor-warning-actor';
const SOURCE = 'executor-warning-source';

function makeEntry(): GameEntry {
  const effect = { trigger: 'on_play', actions: [{ kind: 'unsupported_transaction_test_kind' }] };
  return {
    state: gameState({
      players: [player({ id: ACTOR })],
      cards: { [SOURCE]: { id: SOURCE, type: 'magic', effects: [effect] } },
      turn: baseTurn(ACTOR),
    }),
    bus: new EventBus(),
    logs: [],
    pending: null,
  };
}

afterEach(() => {
  games.clear();
  jest.restoreAllMocks();
});

test('does not emit an unsupported-action warning when its transaction rolls back', async () => {
  const live = makeEntry();
  games.set(GAME_ID, live);
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  let effectExecuted = false;

  await expect(runGameTransaction(GAME_ID, async work => {
    const actor = work.state.players.find(candidate => candidate.id === ACTOR)!;
    const effect = (work.state.cards[SOURCE] as any).effects[0];
    const result = await resolveActions({
      state: work.state,
      bus: work.bus,
      entry: work,
      logs: work.logs,
    } as any, actor, effect.actions);
    expect(result).toBe(false);
    effectExecuted = true;
    throw new Error('injected transaction rollback');
  })).rejects.toThrow('injected transaction rollback');

  expect(effectExecuted).toBe(true);
  expect(games.get(GAME_ID)).toBe(live);
  expect(warn).not.toHaveBeenCalled();
});
