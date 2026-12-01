# Независимый аудит: ручной `resolvePendingNow`, effect-draw путь

**Область:** только путь официального добора `drawCard` → `on_opponent_would_draw` → ручной ответ через `resolvePendingNow` → возобновление официального добора. Backend не изменялся. Вне области: таймерный callback, nested sacrifice continuation, continuation.ts/V2 envelope, direct cancel, playWithTargets/redirect и ветвления по имени карты.

## Краткий вывод

В проверенном ручном пути окно события `on_opponent_would_draw` открывается до того, как официальная карта сдвигается из колоды в руку. При ручном ответе `resolvePendingNow` исполняет эффект реактора, закрывает/переключает pending-окна, после чего вызывает `resumeDeferredDraw`. Пока в очереди остаются окна, сам официальный добор не выполняется; после последнего окна колбэк возобновляет `drawCard`, которое видит сохранённый `deferredDraw` и пропускает повторный `dispatchTrigger`. В проверенных сценариях официальный добор происходит ровно один раз, двойное перемещение одной официальной карты тестами не наблюдается.

Этот вывод подтверждён чтением текущих исходников и целевыми тестами. Это не утверждение обо всех путях добора вне заданной области.

## Трасса исходников

1. **До перемещения карты ставится deferred-маркер и отправляется единственная диспетчеризация.** `server/src/gameService.ts:1161-1169`: при `!state.turn.has_drawn && !entry.deferredDraw` создаётся `{ playerId, via, canceled: false }`, выполняется `await dispatchTrigger(..., 'on_opponent_would_draw')`, и при открытом pending немедленно возвращается без перехода к блоку, который перемещает карту. Если pending не возник, маркер удаляется перед непосредственным добором.
2. **Официальное перемещение находится ниже окна.** `server/src/gameService.ts:1171-1198`: при продолжении берётся верхняя карта через `deck.pop()`, она добавляется в `current.hand`, выставляется `has_drawn = true` и пишется одна official draw-запись.
3. **Событие основано на trigger-данных карт.** `server/src/engine/executor.ts:648-699`: `dispatchTrigger` обходит стабиль соперников, отбирает эффект по `eff.trigger === event`, и для любого optional-эффекта запрашивает окно реакции; автоматический запуск относится только к не-optional эффектам без окна. Для данного аудита тестовые реакторы определены как `trigger: 'on_opponent_would_draw', optional: true`.
4. **Ручной resolve подтверждённого optional-эффекта.** `server/src/gameService.ts:2474-2506`: ветка `trigger_effect` при `confirm === true` находит карту/эффект, запускает `resolveEffect`, затем очищает текущий pending; при отсутствии confirm эффект не запускается, pending также закрывается.
5. **Продолжение выполняется после реакции, а не повторным dispatch.** `server/src/gameService.ts:2560-2561` вызывает `openNextQueuedReaction(...)`, затем `resumeDeferredDraw(...)`. `server/src/gameService.ts:115-129`: resume ничего не делает, пока есть `pending` или `pendingQueue`; при готовности вызывает `drawCard` с сохранёнными `playerId` и `via`. Сам `drawCard` проверяет `!(entry as any).deferredDraw` перед диспетчеризацией (строки 1162-1169), поэтому resume с существующим deferred-маркером повторно trigger не рассылает.
6. **Двойного перемещения по одному resume в этой трассе не видно.** Перемещение официальной карты централизовано в нижнем блоке `drawCard` `gameService.ts:1171-1198`; он выполняет его только при `!state.turn.has_drawn`. После обычного успешного добора выставляет `has_drawn = true`, а `resumeDeferredDraw` удаляет маркер только после успешного результата (`gameService.ts:127-128`).

## Доказательства тестами

- `server/test/v74FollowupTriggers.test.ts:48-75`: до ответа рука пуста, карта остаётся в deck; после non-canceling ручного ответа карта в руке, deck пуст.
- `server/test/v74FollowupTriggers.test.ts:257-303`: два владельца реакций получают последовательные окна; после первого ответа официальная карта всё ещё не перемещена, после второго она в руке ровно один раз, deferred-маркер удалён.
- `server/test/resolvePendingDrawTransaction.test.ts:85-108, 267-297`: тестовый сценарий имеет эффект-draw у первого реактора и второй queued reaction; после первого ответа effect-card у владельца ровно один раз, официальная карта всё ещё в deck, после второго официальная карта в руке ровно один раз, в логе ровно одна запись `mode === 'official'`.
- `server/test/resolvePendingResponse.test.ts:27-66`: два ручных ответа закрывают queued реакции, после второго ответ содержит завершённое состояние, официальный верх колоды у актора, deck пуст и deferredDraw отсутствует.
- `server/test/resolvePendingDrawTransaction.test.ts:223-265`: отдельно проверен rollback при искусственном исключении после мутации эффекта: live state/pending/queue/deferredDraw/logs/revision/timer не изменены, публикаций нет.

## Проверки запуска

Запущено: `npm --prefix server test -- --runInBand test/resolvePendingDrawTransaction.test.ts test/resolvePendingResponse.test.ts`

Результат: **2 suites passed, 7 tests passed**, exit code 0. Тесты, не перечисленные в команде, этим запуском не проверялись.

## Границы вывода

Аудит намеренно исключает таймерный callback и другие перечисленные в задаче ветки. Тест `v74FollowupTriggers.test.ts` прочитан как дополнительное свидетельство, но в запущенную команду не включался. Изменений backend-кода не вносилось.