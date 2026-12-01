# ARCHIVE_MEMORY — полная история до сокращения 2026-11-20

Источник: дословная версия прежнего docs/MEMORY.md. Основной источник актуального статуса — docs/MEMORY.md.

---

# MEMORY.md — Краткосрочная память проекта

> Читать **перед началом** любой сессии.
> Обновлять: когда задачи завершены, баги найдены, архитектурные решения приняты.

### 2026-11-20 — scope A.2a-resolve расширен решением Даниила

Даниил разрешил замкнуть весь транзитивно достижимый контур ручного `resolvePendingNow` в transaction-aware working copy с commit-before-publish. Scope включает `deferredDraw`, `drawCard`/trigger dispatch, достижимые resolver helpers (включая choice/hand-limit/queued reaction при фактической достижимости) и staging всех побочных эффектов. Частичная миграция запрещена, если путь продолжает писать в live store или публиковать до commit. Backend получает нужное владение backend-файлами для этого этапа; приёмка требует REST/socket regression coverage, полный `npm test`, `tsc --noEmit` и `git diff --check`.

---

### 2026-11-19 — решение Даниила по §448/§450

Даниил подтвердил §450 как целевое правило для каждой попытки `kind: draw`, включая draw внутри эффекта. §448 документально уточнён: обязательное окно `on_opponent_would_draw` по §450 — исключение из запрета остальных trigger-окон первого среза; `on_enter_stable` и прочие окна остаются вне среза. Отсутствие pre-draw dispatch в `executeDraw` — подтверждённое расхождение runtime с выбранным контрактом. Следующая текущая задача проекта — независимая приёмка Coordinator Contract V1 A.1; V7-4 draw continuation runtime superseded этим контрактом и не входит в A.1.

### 2026-11-19 — read-only trace deferred draw и блокер контракта

Read-only baseline-классификация Backend принята и сверена с актуальными контрактом и Kanban. Четыре effect-draw assertions проверяют выбранное §450 поведение (pre-draw dispatch до каждой карты), которого `executeDraw` пока не выполняет; это подтверждённое runtime-расхождение, но не автоматическая валидация всех деталей старых deferred-draw fixtures. Nested-sacrifice — отдельный неподходящий для узкого draw gate сценарий: fixture использует запрещённый в first-slice §448 trigger `on_opponent_sacrifices` и требует nested suspend/resume, которого текущий runtime не гарантирует. В `continuationV2Runtime.test.ts` assertion ожидает envelope version 2, тогда как текущие `gameStore.ts` и `engine/continuation.ts` используют version 1; этот deferred-draw assertion относится к superseded runtime proposal, не к текущему Coordinator Contract V1. Backend не запускал тесты и не менял файлы для этой baseline-классификации. Текущий следующий шаг — независимый diff/source review A.1 coordinator/revision/generation/pending claim и свежий scoped gate; A.1 ещё не принят. A.2 разрешён только после A.1 acceptance.

### 2026-11-19 — follow-up testHelperIsolation и классификация regression gate

Независимо принято удаление test-only `POST /test/create`, `GET /test/state/:id`, `POST /test/set/:id` из production `gameRouter` и обхода `/test*` в `gameOverGate` (`server/src/routes/game.ts`). Свежий узкий gate: `cd server; node node_modules/jest/bin/jest.js --runInBand test/testHelperIsolation.test.ts test/gameOverBlocks.test.ts` — PASS, 2 suites / 5 tests; `node node_modules/typescript/bin/tsc --noEmit` — exit 0; `git diff --check -- server/src/routes/game.ts` — exit 0. Изменение route — 2 insertions / 53 deletions.

Полный backend Jest gate остаётся красным (предыдущий свежий запуск: 3 failed / 75 passed suites; 6 failed / 655 passed / 4 skipped). Диагностика: 5 `v74ExecutorDrawTrigger` и 1 `continuationV2Runtime` падают на deferred-draw/runtime ожидании `pending.kind === "trigger_effect"` (получено undefined); один nested sacrifice также не находит ожидаемую карту. Mongo regression — `MONGODB_TEST_URI` не задан в последней диагностической среде; suite требует разрешённый loopback URI и базу `uu_test`, поэтому без URI не запускать. Это только условие запуска, не новая функциональная регрессия: в Kanban уже отмечен scoped run `MONGODB_TEST_URI=mongodb://127.0.0.1:27017/uu_test` — 1 suite / 1 test PASS. Эти сбои не являются доказательством регрессии узкого route-фикса; A.2 не начинать, пока не сверены deferred-draw ожидания и не согласован baseline/следующий отдельный scope. Следующий безопасный шаг — отдельная baseline-диагностика deferred-draw без изменения реализации. Свежий точечный rerun `node node_modules/jest/bin/jest.js --runInBand test/v74ExecutorDrawTrigger.test.ts` из `server/` подтвердил 5/5 failure: четыре сценария отсутствуют ожидаемый `pending.kind === "trigger_effect"` в pre-draw окне; nested-sacrifice test падает раньше этого assertion — после принятия sacrifice watcher колода уже без `NESTED_TRIGGER_DRAW` (`:316`). `GAME_RULES.md` §11 задаёт общие окна реакции до исполнения валидированного действия, но не фиксирует точный контракт `on_opponent_would_draw`/nested continuation; пока не считать тест или production доказанно неверным. `nurseryMongoRegression` — только unset URI в текущем окружении, ранее scoped loopback `uu_test` запуск прошёл 1/1. A.2 не начинать до отдельной классификации этих runtime failures и baseline gate.

## Текущий статус (14.11.2026, V7-4: отложена механика жертвы)

**Продолжение V7-4 draw continuation (15.11.2026):** этап 1 schema-only принят Аналитиком как промежуточный результат (`JsonValue`, `ContinuationEnvelope version:1`, optional `GameEntry.continuation`; runtime без изменений). Этап 2 принят после независимой проверки `server/src/engine/continuation.ts` и `server/test/continuation.test.ts`: typed plain-data frame union (Play/Effect/Action/Trigger/Draw), pure stack/cursor helpers, strict envelope/frame parser и JSON round-trip; runtime не подключён. Свежие проверки из `server/`: целевой Jest — 1 suite, 11/11 passed; `npx tsc --noEmit` — exit 0. Полный Jest — 67/68 suites прошли, 586 passed / 2 failed / 4 skipped; оба ожидаемых RED `v74ExecutorDrawTrigger.test.ts` (строки 57, 138), вне scope этапа 2; Jest сообщил о незавершённых async operations. Следующий изолированный этап — чистые DrawFrame lifecycle helpers, принятые 15.11.2026; после них отдельно draw suspend/resume и PlayFrame/service. Для этапа 4 свежие независимые проверки: целевые Jest 3 suites / 27 tests PASS, `npx tsc --noEmit` exit 0; полный Jest 69/70 suites, 602 passed / 2 failed / 4 skipped, оба ожидаемых RED `v74ExecutorDrawTrigger.test.ts:57,138`, Jest сообщил о незавершённых async operations. Runtime/service остаются вне принятого scope. Общий `deferredDraw` и official `/draw` не трогать. Shared worktree содержит чужие изменения; whitespace-blocker в `docs/MONETIZATION_AND_AVATARS.md` не исправлять Аналитику без согласования владельца. Незакоммиченные существующие файлы shared worktree не приписывать автору без подтверждения.

**Тестовая регрессия Card effect trigger schema (16.11.2026):** принято только `server/test/cardTriggerSchema.test.ts`: тесты всех 19 `CATALOG_TRIGGERS`, 8 `LEGACY_TRIGGERS` и отклонения неизвестного значения. Независимо свежие проверки из `server/`: `npm test -- --runInBand test/cardTriggerSchema.test.ts` — 1 suite / 28 tests PASS; `npx tsc --noEmit` — exit 0; scoped `git diff --check` — exit 0. Полный Jest — 70/71 suites, 630 passed / 2 failed / 4 skipped; оба RED ожидаемые, вне scope: `v74ExecutorDrawTrigger.test.ts:57,138`; Jest сообщил о незакрытых async operations. Runtime не менялся и V7-4 целиком не принимается.

**Статус deferred draw V7-4 (15.11.2026):** реализация `on_opponent_would_draw` внутри `kind: draw` остаётся BLOCKED, отдельный тестовый файл `server/test/v74ExecutorDrawTrigger.test.ts` уже существует: контракт (1) JSON round-trip с двумя последовательными draw, (2) вложенный draw из `on_opponent_sacrifices` с продолжением внешнего эффекта. Бэкенд сообщил запуск из `server/`: `npm test -- --runInBand test/v74ExecutorDrawTrigger.test.ts` — EXIT=1, 2/2 теста не прошли (нет окна до draw, второй сценарий мутирует deck до закрытия реакции); изменений файлов со стороны исполнителя нет, полный Jest/tsc не запускались. Причина BLOCKED — scope переноса всей цепочки слишком крупный для одного изменения. Согласована последовательная декомпозиция: (1) plain-data frame union/storage/round-trip invariant без runtime behavior; (2) pump + Trigger/Effect/Action frame infrastructure на существующем engine-independent уровне; (3) draw pre-dispatch/cancel/progress/resume; (4) PlayFrame + обе service дороги pending resolution + queue gating; (5) handoff Тестировщику на расширение сценариев, независимый review и свежие полные гейты. Каждый следующий шаг начинается только после приёмки предыдущего. Общий `deferredDraw` официального `/draw` не трогать. Незакоммиченный backend diff по-прежнему не атрибутировать без подтверждения.

**Статус §1.5 API-контракта (13.11.2026):** остаточный V7-4 раздел `docs/API_CONTRACT.md` актуализирован и сверён с `resolvePendingNow`. Описаны `confirm:true` только с обязательным `byPlayerId` владельца для optional trigger, отказ без confirm и служебный `optional_declined`, `skip` без отдельной семантики, владельцы `chooserId`/`actorId`, выбор карты и формы ответа. Явно отмечено, что отменённый `trigger_effect` (`cancelLevel > 0`) обрабатывается раньше optional-ветки и что обычный trigger исполняется только без отмены. Проверки: семантический checklist раздела — 8 пунктов PASS; `git diff --check -- docs/API_CONTRACT.md` — exit 0. Это принимает только документальный follow-up, не всю V7-4.

**Фаза:** V7-3 полностью принят. По решению Даниила от 14.11.2026 ветка V7-4 про отмену жертвы («Вмешательство») отложена: сложную механику `on_opponent_would_sacrifice` пока не реализовывать; связанную карту не включать в игровую колоду. Карта деактивируется в JSON-каталогах через `active:false` и `deck_count:0`. `on_opponent_sacrifices` остаётся post-success событием; это решение не меняет его семантику и не закрывает остальные независимые пункты V7-4. Точный continuation/pending-контракт и целевые тесты пред-жертвы вернутся на обсуждение при возобновлении. Старый post-success RED в `server/test/v74FollowupTriggers.test.ts` для этого контракта невалиден. Реализация при возврате — data-driven через `kind`/`trigger`, без name-based логики.
**Последние исторические проверки:** `npm test -- --runInBand --detectOpenHandles` — EXIT=0, 65 suites, 566 passed, 4 skipped; Jest сообщил открытый hand-limit Timeout (`schedulePendingResolution` → `openHandLimitWindow` → `endTurn`, `playContract.test.ts:273`). `npx tsc --noEmit` — EXIT=0. Oceloticorn blocker закрыт: name-based fallback удалён, поведение управляется flags; регрессия 6/6, предыдущий полный гейт 66 suites / 572 passed / 4 skipped, TSC 0. **Свежий гейт после снятия невалидного direct-cancel RED (14.11.2026):** `npm test -- --runInBand --silent` — EXIT=0, 66 suites, 572 passed, 4 skipped; Jest предупредил о незавершённых асинхронных операциях после прогона. `npx tsc --noEmit` — EXIT=0. Hand-limit Timeout остаётся отдельным follow-up.
**Ограничение приёмки:** `server/src/gameService.ts` и другие backend-файлы содержат ранее существовавшие незакоммиченные изменения V7-4; рабочее дерево общее, их авторство не приписывать без подтверждения. Текущая V7-4 не принята: контракт согласован, но полный зелёный гейт сам по себе не подтверждает незакрытые целевые контракты V7-4. Отдельно ранее проверенные pull/sacrifice/unicorn-effect/Neigh и data-driven Oceloticorn результаты сохраняются. Jest предупреждение об открытых async operations/hand-limit Timeout вынесено в отдельный follow-up.

**Последний принятый гейт V7-3:** tsc EXIT=0, 63 suites, 541 passed, 4 skipped. Jest EXIT=0.

- V7-3 реализованы 4 kind: prevent/destroy, prevent/on_enter_stable, reactive_trigger, modify_action.
- V7-3 принят ✅.
- Все хардкоды по имени карты отсутствуют.
- Следующий шаг — анализ покрытия и планирование V7-4.

---

## Последние архитектурные решения

| Дата | Решение |
|------|---------|
| 14.11.2026 | По решению Даниила признан невалидным и снят RED на direct `cancel` в post-success `on_opponent_sacrifices`; не вводить no-op без активной цели и не откатывать жертву. Возобновить direct `cancel` только по отдельному контракту/тесту с реально активной stack-целью. | Аналитик |
| 12.11.2026 | V7-2 принят ✅. isPlayPrevented + prevent/play + restrict_action/play_spell+magic работают. Остаток → V7-3. |
| 12.11.2026 | while_in_stable — 5 kind без case в executeAction. Исправлено: prevent (play) и restrict_action получили isPlayPrevented. |
| 05.11.2026 | Малыш — source_zone='nursery_only', isNurseryOnly строго по флагу |
| 05.11.2026 | Хардкод enter-эффектов снесён, драйвер данных — до skipGenericLoop |
| 04.11.2026 | scope — приёмка закрыта, мутация self→[] не просится для sacrifice |
| 03.11.2026 | Карты → чистые данные, движок без сравнений по имени |
| 29.10.2026 | Аналитик решает спорные механики, Codex отключён |
| 28.10.2026 | Основной движок — routes/game.ts, gameInstance (сохранить для ботов) |
| D1b-2: решафл сброса в колоду при доборе (executeDraw) | 11.11.2026 | Аналитик |
| D-2: code в REST-ошибках (400-409, 4 test suites); сокет S19 → nothing_pending | 11.11.2026 | Тестировщик |

---

## Кто за какой файл отвечает (границы владения)

| Файл/папка | Владелец |
|------------|----------|
| server/src/** (кроме test/ и data/) | Бэкенд |
| server/test/** | Тестировщик |
| server/src/routes/game.ts, gameStore.ts | Аналитик |
| server/src/engine/executor.ts | **Бэкенд** (на время V7-2 может перезаписывать целиком) |
| server/data/unicorns.json, catalog.v2.json, routes/unicorns.ts | Аналитик |
| client/src/** | Фронтенд |
| docs/** | Все (пишет своё, обновляет общее) |

---

## Открытые баги

| ID | Описание | Статус |
|----|----------|--------|
| BUG-NM-EXSELF | nightmare_unicorn_ultimate жертвует сам себя (exclude_self не читался при входе) | Закрыт 06.11.2026 |
| BUG-SWAP-05 | Невозможный обмен → нет 409, карта играется бесцельно | Закрыт 07.11.2026 |
| D5 | 128 action-селекторов из каталога не читались (читали .from/.source а каталог даёт .target) | Закрыт |
| #50 | draw_card работает только в фазе begin_turn, не проверяет playerId | Открыт, низкий |
| Мохибейк | 18 строк cp1251-мусора в gameService.ts (комментарии) | Открыт, косметика |

---

## Последние значимые коммиты

- `9d1bcfa` — HEAD (03.11.2026, история переписана)
- Система бэкапов: файлы `.prev_*` в server/src/client/src

---

## Ключевые номера

- RED-тесты (M-мутация): падающий ассерт с текстом ошибки, не просто toBeDefined
- Мост: после ~14 команд → STATUS; обрыв → продолжать без разрешения
- База: MongoDB 8.0.14 на 127.0.0.1:27017, uu_new
- Effect coverage: 43 kind (22 live, 21 NIKTO), 19 triggers (7 live, 12 NIKTO)
## 12.11.2026 — V7-4: dispatchTrigger + on_opponent_* (@Единорог Бэкенд)
- `server/src/engine/executor.ts`: новый `dispatchTrigger(ctx, actorId, event)` — data-driven скан стабильов по `effects[].trigger === 'on_opponent_*'` (без хардкодов имён); condition/while_source_in учитываются. Опасные (destroy/steal/sacrifice/force_discard), stack-scope, uncounterable → окно реакции (pending `trigger_effect` через `requestReactionWindow`, расширен триггерами on_opponent_* + флагом `optional`); безопасные не-optional → немедленный `resolveEffect`; optional → окно без автоисполнения.
- `server/src/gameService.ts`: в `performPlayNow` после резолва карты диспетчеризация событий из ТИПА карты (`on_opponent_play`, `on_opponent_plays_unicorn` (isUnicornCard), `on_opponent_plays_upgrade_downgrade`, `on_opponent_plays_spell` (magic), `on_opponent_plays_neigh` (instant+subtype neigh)); в `pendingTimeout` + `resolvePendingNow` для optional-окон: исполнение только при `confirm: true` от владельца, иначе отказ (лог `optional_declined`).
- Доказательства: `npx tsc --noEmit` → exit 0; `npm test` → 63/63 suites, 541 passed / 4 skipped, exit 0.
- Контракт: `docs/API_CONTRACT.md` — `PendingAction.optional` (+семантика confirm/skip).
- Статус: обновлены фикстуры `DK1/DK2`, подтверждение/skip требуют `byPlayerId`, отказы без/с чужим владельцем дают 400; очередь проверяется до полного дренажа. Гейт 13.11: целевой тест 13/14 (единственный RED — `on_opponent_plays_unicorn` через прямой `/play`), полный Jest 63/64 suites, 554 passed / 4 skipped; `npx tsc --noEmit` exit 0. Баг передан Бэкенду: событие unicorn отсутствует на прямом пути `/play` после недавнего подключения `playCard`.
- Контракт: `docs/API_CONTRACT.md` — `PendingAction.optional` (+семантика confirm/skip).
- Статус: Бэкенд сообщил DONE для прямого `/play`: исправлены аргументы `isUnicornCard` на прямом и отложенном путях в `gameService.ts`; целевые 14/14, полный Jest 555 passed / 4 skipped (64 suites), `npx tsc --noEmit` exit 0. Это пока не принято Аналитиком: нужны независимая проверка diff и свежий гейт; Jest сообщил об открытых асинхронных операциях.
- Статус: маршрутный follow-up `/playWithTargets` независимо принят Аналитиком: исправление в `server/src/routes/game.ts` диспатчит события по типу карты после успешного розыгрыша; целевой тест `npm --prefix server test -- --runInBand test/onOpponentTriggers.test.ts` → 14/14, полный `npm --prefix server test -- --runInBand` → 64 suites, 555 passed, 4 skipped, `Set-Location server; npx tsc --noEmit` → exit 0. В обоих запусках Jest сообщает об открытых async-операциях. Полная V7-4 остаётся в работе/на проверке; приёмка этого follow-up не означает закрытие всей V7-4.
- Решение тимлида, 13.11.2026: следующий шаг после исправления прямого `/play` и `/playWithTargets` — не начинать новую фичу, а отдать V7-4 на независимый аудит Тестировщику. Аудит должен проверить покрытие событий и типов карт, поведение optional confirm/skip и владельца окна, последовательность нескольких реакций, отсутствие хардкодов по имени карты; отдельно локализовать или оценить предупреждение Jest об открытых async-операциях. До аудита V7-4 не закрывать. После ответа — независимая приёмка Аналитиком и только затем либо закрытие V7-4, либо точечные follow-up.

