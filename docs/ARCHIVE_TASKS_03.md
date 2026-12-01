- [ ] V7-4: `on_opponent_would_sacrifice` и механика «Вмешательства» — ОТЛОЖЕНО 14.11.2026 по решению Даниила. Не реализовывать и не включать карту в игру до отдельного возобновления. Контракт на будущее: отмена до перемещения/триггеров; отменённая стоимость входа отправляет единорога в сброс; отмена первой жертвы прекращает эффект. Старый post-success RED невалиден для этого поведения. В JSON-каталогах карта отключается `active:false`, `deck_count:0`; состояние Mongo отдельно проверить при возобновлении, без изменений БД без отдельного разрешения.
- [x] Удалить name-based fallback Oceloticorn из `server/src/routes/game.ts`; поведение data-driven через flags. Regression: `ocelotcornNeighFlags.test.ts` 6/6; полный гейт 66 suites / 572 passed / 4 skipped; TSC 0 (13.11.2026).
- [x] Актуализировать §1.5 `docs/API_CONTRACT.md`: `confirm`, optional `trigger_effect`, владелец окна, отказ без подтверждения, `skip`, ветки отмены и HTTP outcomes; сверено с REST-реализацией.

### Приоритет 6 — Перенос макетов из Figma
- [ ] **Read-only inventory и mapping** — выполнены 16.11.2026: 114 фреймов / 6 разделов сопоставлены с текущими 6 маршрутами; детали/пробелы — `docs/FIGMA_FRONTEND_INVENTORY_2026-11-16.md`. Не является visual-приёмкой 1:1.
- [ ] Проверить оболочку и ключевые игровые экраны свежим UI coverage/screenshot этапом, затем согласовать вертикальные срезы переноса.
- [ ] Ассеты 1:1
- [ ] UI компоненты
- [ ] **Анимации и Game Feel (Фронтенд, отложено до завершения текущего спринта):** добавить анимации появления карт, наведения, розыгрыша карты и тряски экрана, используя Framer Motion; детали и таблица анимаций — согласно ранее согласованной таблице Даниила.
- **Приоритет интерфейса по решению Даниила:** до переноса по Figma 1:1 не брать отдельные точечные frontend-дефекты/полировку; известный responsive overflow DSL оставить записанным как кандидат на повторную проверку после редизайна. Монетизацию не начинать без отдельного scope/решения о запуске.

### Приоритет 7 — Система Аватаров и Монетизация *(отложено; не брать в работу до завершения текущего спринта и отдельного решения о старте)*
- [ ] Схема БД для аватаров: отдельные данные/коллекция аватаров и поле `bonuses: string[]`; аватар — отдельный визуальный слот, не игровая карта. Основа: `docs/MONETIZATION_AND_AVATARS.md`, блок 2.
- [ ] Триггер `on_game_start` для бонусов аватара: применить согласованные стартовые бонусы при старте игры с соблюдением ограничений и баланса из `docs/MONETIZATION_AND_AVATARS.md`; gameplay/pay-to-win детали уточнять до реализации.
- [ ] UI экрана выбора аватара: первый вход — выбор 1 из 3 обычных аватаров, предпросмотр, редкость/бонус/описание и подтверждение; основа: раздел 6.1 `docs/MONETIZATION_AND_AVATARS.md`.

---

## 📋 Архив закрытых задач

| Задача | Дата |
|--------|------|
| exclude_self — фильтр в executor.ts | 06.11.2026 |
| BUG-SWAP-05 (терминальный 409 при 0 кандидатах) | 07.11.2026 |
| Словарь эффектов docs/effect-vocabulary.md | 07.11.2026 |
| Тесты API-контракта (17 тестов, 4 мутации) | 11.11.2026 |
| API_CONTRACT.md переписан под реальный код | 11.11.2026 |
| V7-1-2: while_in_stable диспетчер (24 карты) | 12.11.2026 |
| D-2b/c/d: SocketErrorCode расширение | 11.11.2026 |
| Priority 4: снятие name-сравнений | 12.11.2026 |
| Анализ покрытия while_in_stable (effect-coverage.md) | 12.11.2026 |
| V7-4 follow-up draw-trigger ? DEFERRED 16.11.2026 by Daniil (option B). The pure DrawFrame helpers (stage 4) are accepted; no runtime pre-trigger, effect-cursor continuation, or service pending integration is in scope. Two integration RED tests remain unresolved/out of scope. Resume only after separate scope approval. | Deferred | 16.11.2026 |

- **Принято 14.11.2026:** Тестировщик удалил только тест `direct cancel action in a non-draw trigger is supported without executor fallback warning` из `server/test/v74FollowupTriggers.test.ts`; implementation/остальные тесты не заявлены изменёнными. Независимо: целевой набор 11/11 PASS; свежий `npm test -- --runInBand --silent` — 66/66 suites, 572 passed, 4 skipped, exit 0; `npx tsc --noEmit` — exit 0. Jest сообщил об оставшихся асинхронных операциях после прогона (отдельный hand-limit Timeout follow-up). Принято только снятие невалидного RED; Direct `cancel` отложен до контракта с реально активной stack-целью. V7-4 не принят.


> 15.11.2026 — `server/test/v74ExecutorDrawTrigger.test.ts` создан Тестировщиком и оставлен RED по двум согласованным контрактам: nested draw не должен расходовать deck до `on_opponent_would_draw` pending; при JSON restore ожидается сохранённый pending и возобновление всей `play` цепочки ровно один раз. BLOCKED от Тестировщика — обе несостыковки production continuation; он не менял исходники, probe удалён, полный baseline/TSC не запускались. Аналитик сверил с `docs/MEMORY.md` и утверждённым draw/play continuation scope в этой карте: тестовые ожидания не менять без нового решения; передать Бэкенду устранение root cause только в `server/src/**`, затем потребовать свежие целевой/полный Jest + `tsc --noEmit` и независимую приёмку. Пред-sacrifice остаётся отложен.


> 15.11.2026 — уточнение после read-only аудита Бэкенда: этап (1) frame union/storage НЕ передавать в реализацию до завершения полного инвентаря достижимых caller-циклов и их continuation-state. Найдены дополнительные вложенные продолжения через вход в стойло, уничтожение, поиск/перемещение и жертву; пять общих типов сами по себе не доказывают достаточность схемы. Следующий handoff — только read-only аудит с точками кода, стадиями/cursor/накопителями каждого достижимого caller и перечислением сериализуемого локального состояния. Изменение runtime и тестов не входит; scope `/draw`/`deferredDraw` остаётся исключённым. После аудита Аналитик фиксирует минимальный безопасный scope схемы.


> 15.11.2026 — уточнение BLOCKED после частичного аудита: backend подтвердил точку `POST /:id/playWithTargets` в `server/src/routes/game.ts` (801–918), отдельный play pipeline с `resolveActions`, циклом `resolveEffect`, enter-effects и `dispatchTrigger`; также не доказаны маршрутизация всех play roots до continuation и достижимость повторных `case 'sacrifice'`/`case 'destroy'`. Поэтому общий аудит остаётся открытым. Следующий запрос узко проверяет эти барьеры и трассирует, входит ли `playWithTargets` в согласованный play/draw scope (есть ли достижимый draw + pending continuation); не реализовывать схему и не менять тесты/код. Текущий backend report — частичный, полноту caller inventory не подтверждает.


> 15.11.2026 — закрыт узкий follow-up caller-аудита: `POST /api/game/:id/playWithTargets` подтверждён как достижимый будущий root для `kind: draw` из `on_play` через `resolveEffect → executeAction → executeDraw`; текущий `executeDraw` не создаёт `on_opponent_would_draw` pending (явный dispatch в `gameService.ts` относится к отдельному `/draw`/`deferredDraw`, исключённому из scope). Повторные `case 'sacrifice'`/`case 'destroy'` в исполняющем switch недостижимы: первые ветви завершаются `return`; одноимённые case в `isActionPossible` — отдельная feasibility-проверка. Это не закрывает полный caller inventory: `playWithTargets` после открытия будущего child-pending должен сохранять весь незавершённый play route/context, а оставшиеся достижимые caller/return циклы и локальные continuation-state не инвентаризированы. Schema/storage по-прежнему отложены; следующий шаг — read-only полный инвентарь согласованного play/draw scope с точками вызова/возврата, стадиями, cursor/accumulator и сериализуемым локальным состоянием; `/draw`/`deferredDraw`, пред-sacrifice/general cancel и arbitrary deferred effects исключены.


> 15.11.2026 — Результат расширенного read-only caller-аудита Бэкенда: описаны continuation-state для общих resolve loops, enter/destroy/pull/search/move/sacrifice и вложенных placement путей; отчёт прямо НЕ подтверждает полноту caller inventory/frame union. Схему/storage не реализовывать. Остаётся классифицировать достижимые roots и границы scope: `playWithTargets`, dispatcher/turn-start direct `resolveEffect`, реакционный `on_opponent_plays_neigh`, а также доказать, какие из них могут породить будущий draw pending и какие возвраты требуют сериализации. Следующий handoff — только read-only точечная трассировка этих roots до draw/return; никаких runtime/test изменений. После закрытия этих границ Аналитик уточняет минимальный безопасный scope и только затем отдельный handoff на schema.


> 15.11.2026 — Самостоятельная read-only проверка узких roots после BLOCKED от Бэкенда (`interrupted`): подтверждены три дополнительные точки, требующие классификации перед schema. `POST /:id/playWithTargets` (`routes/game.ts:671`, прямая ветка 801+) выполняет `resolveActions(costs)` и затем цикл `resolveEffect(on_play/immediate)`; после возврата ещё остаются placement/discard, post-play `dispatchTrigger`, списание AP и финализация ответа. `executeDraw` (`executor.ts:1340–1380`) сейчас немедленно меняет deck/hand и не открывает `on_opponent_would_draw`; ожидаемый pre-draw interception ещё не реализован, поэтому этот root включён в будущую область только при внедрении данного контракта.
>
> Turn-start direct roots: `POST /turnStart` вызывает `triggerTurnStartEffects` (`executor.ts:217+`), чей проход напрямую `await resolveEffect` для обязательных `on_turn_start` эффектов внутри вложенных zone/card/effect loops; также `/turnStart/activate` и `/turnStart/choose` напрямую зовут `resolveEffect`. Они могут содержать data-driven `kind: draw`, но сейчас `executeDraw` не открывает would-draw окно. Reaction roots: обычные play paths dispatch `on_opponent_plays_neigh`; `reactNeigh` после оплаты Neigh увеличивает `cancelLevel` и dispatch-ит тот же event (`gameService.ts:1743–1759`). Эффект такой реакции исполняется из `resolvePendingNow` (`gameService.ts:2403+`); его контекст создаётся напрямую без `ctxFor`/`requestReactionWindow`, поэтому будущий nested would-draw dispatch здесь потребует отдельно обеспечить callback и учесть внешний pending/queue.
>
> Граница аудита остаётся открытой: это классификация только названных roots, не полный inventory всех достижимых callers/cursors и не обоснование достаточности frame union. Schema/runtime/test не менялись; новые tool-driven тесты не запускались. До отдельного решения проверить полный caller graph, контекстную инъекцию для trigger-effect resume и минимальные serializable post-child данные. `/draw`/`deferredDraw`, arbitrary deferred events и пред-sacrifice/general cancel остаются вне scope.


> 15.11.2026 — Декомпозиция по запросу Даниила «не держать одну задачу днями»: вместо ещё одного общего аудита первый implementation handoff узкий и ограничен одним файлом `server/src/gameStore.ts`: добавить только версионируемую JSON-safe оболочку continuation (`version`, stack `frames` из рекурсивного JSON-типа) как необязательное поле GameEntry. Не добавлять executor behavior, frame semantics/cursors, route wiring и не трогать тесты. DONE: diff только в указанном файле; данные оболочки проходят JSON.stringify/parse без потери; `cd server && npm test -- --runInBand --silent` exit 0; `cd server && npx tsc --noEmit` exit 0. После проверки этот мини-этап закрывается; следующий отдельный handoff — Тестировщику на узкий round-trip тест envelope, затем отдельный этап для первого frame-вида. Если оболочка не проходит оба гейта/требует затронуть другие production files, исполнитель сразу BLOCKED с конкретной причиной, не расширяет scope.


## V7-4 A — ContinuationV2: superseded scope proposal (19.11.2026)

> **Историческая запись.** Последующее решение Даниила по Coordinator Contract V1 и этапам A.1–A.4 находится в начале этого файла и имеет приоритет; см. `docs/GAME_RULES.md` § “Coordinator Contract V1”, `docs/MEMORY.md`, `docs/API_CONTRACT.md` §10. Draw-only ContinuationV2 план ниже не является текущим handoff или действующим scope.

| Задача | Владелец | Статус / DONE когда |
|---|---|---|
| V7-4 A: прежнее предложение runtime ContinuationV2 | Superseded | Не запускать по этой записи; текущая работа — Coordinator A.1 по актуальному контракту выше. |

**Исторический scope, не выполнять без нового решения:** draw-only pre-draw continuation, прежний отдельный round-trip/integration test plan, `/draw`/`deferredDraw` exclusions. Новая последовательность — A.1 coordinator без gameplay; A.2 playCard/performPlayNow/resolvePendingNow/timeout; A.3 turnStart/discard/passDraw; A.4 отдельно оценить playWithTargets.


## 2026-11-24 ? Archived A.2a status detail superseded by current acceptance

**Последний статус (21.11.2026):** Backend завершил узкий source audit `resolvePendingNow`; независимая проверка Аналитика подтвердила transaction copy → commit → staged publish в ручном REST/socket контуре. `runGameTransaction` клонирует state/pending/queue/deferredDraw/logs и буферизует события; `resolvePendingNow` передаёт tx через `performPlayNow`, resolver helpers, очередь и `resumeDeferredDraw`; `ctxFor` берёт данные из tx entry, live store проверяет только на существование. Узкая правка отклонённого `RouteOutcome` теперь бросает до commit и возвращает исходный rejected outcome; независимый targeted gate `awaitChoiceGuard.test.ts` + `resolvePendingOwner.test.ts` — 2 suites/12 tests PASS, `npx tsc --noEmit` и `git diff --check -- server/src/gameService.ts` — exit 0. Это подтверждает rollback candidate, но не весь A.2a: diff `gameService.ts` включает и прежние общие изменения.

**Jest-артефакты и классификация (21.11.2026):** Два сохранённых JSON `_tools/jest_full_fresh_20261121_003726_786.json` и `_tools/jest_full_fresh_20261121_004132_196.json` — идентичные по failing suites снимки с `startTime` 00:17:28Z и 00:21:33Z: каждый показывает 8 failed suites, 18 failed tests, 71/79 suites, 652 passed, 4 pending; в них подтверждены одинаковые 18 assertions. Это более ранние артефакты, не замена указанному позднее в прежнем статусе результату 7 failed suites / 16 failed tests / 72 passed suites / 654 passed / 4 skipped: локальный JSON именно для 7/16 в просмотренных местах не найден, поэтому этот более поздний итог остаётся сообщённым, но не независимо воспроизводимым доказательством.

По сообщениям и контексту тестов: 9 failures в `v74ExecutorDrawTrigger`, `v74FollowupTriggers`, `onOpponentTriggers` и `continuationV2Runtime` классифицированы как A.2a-in-scope draw/trigger/continuation пути; 2 assertions `awaitChoiceGuard` также относятся к rollback, но являются историческим снимком и позднее targeted gate 12/12 прошёл. 5 failures из hand-limit timer и Redirect/`playWithTargets` контекстов вне текущего scope. Ещё 2 `reactions.test.ts` failures в повторном resolve/последовательном pending остаются UNKNOWN по причине/принадлежности. Mongo suite не стартовал из-за отсутствующего `MONGODB_TEST_URI` (ENV, не assertion). Это классификация отчетов, а не доказательство текущего состояния рабочего дерева.

Аудит ручного resolve (21.11.2026, Backend, read-only): REST и socket сходятся в `resolvePendingNow → runGameTransaction`; ручной resolver берёт pending из tx entry и передаёт tx через `performPlayNow`, queued reactions и `resumeDeferredDraw`; `ctxFor` работает с tx entry, а `bus.emit`/publication staged до commit. `draw` trigger dispatch идёт по данным `trigger`; `resumeDeferredDraw` ждёт завершения pending/queue. При этом продолжение хвоста effect action пока не подтверждено как executor frame: JSON round-trip тесты не являются доказательством transaction rollback/publication. Отдельные границы: timeout `schedulePendingResolution` — прямой live resolver вне ручного tx контура; не включать в A.2a без пересмотра scope. `continuationV2Runtime.test.ts` требует version 2/gameId/windowId, что конфликтует с принятым §450 V1 `{version:1,frames}`; не менять контракт молча, классифицировать suite отдельно.

