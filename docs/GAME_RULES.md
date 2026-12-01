# GAME_RULES.md — Анализ механик «Неудержимые единороги»

> Сверка реализации с оригинальной настольной игрой Unstable Unicorns.
> Проверены: `executor.ts` (2106 строк), `routes/game.ts` (1162 строки), `gameInstance.ts`, `API_CONTRACT.md`, `useSocket.ts`, `canReactFlags.ts`, `unicornTypes.ts`.

## Сводка

| № | Механика | Статус | Ключевой источник в коде |
|---|---|---|---|
| 1 | Neigh-цепочки | ⚠️ частично | Общий runtime-resolver pure odd/even не подтверждён |
| 2 | Super Neigh в цепочке | ⚠️ частично | По продуктовому правилу это одна запись цепочки; runtime требует отдельной проверки |
| 3 | Разрешение цепочки | ❌ | Общий runtime-resolver pure odd/even не подтверждён |
| 4 | Маски / Pandamonium / Cat-astrophe | ❌ | blocks_unicorn_effects только гипнорог (L565); нет transform effect |
| 5 | Resolution order | ❌ | 0 isCancelled/isPrevented в executor |
| 6 | Nursery (Ясли) | ✅ | isNurseryOnly() + source_zone; game.ts L10,137,153,195,203 |
| 7 | Hand Limit | ❌ | только в контракте, реализации 0 |
| 8 | Победа 7 единорогов | ✅ | getWinningScore() = 7 |
| 9 | Окно реакций / canReact | ⚠️ частично | canReactFlags на сервере, клиент не читает players[].canReact |
| 10 | skip_phase / goto_end_turn | ⚠️ неполно | goto_end_turn=1 в executor; 0 skip_phase |

---

## 1. Neigh и Super Neigh

**Продуктовое правило (18.11.2026):** отменяющие реакции разрешаются по pure odd/even — каждая принятая карта, включённая в цепочку, даёт ровно одну запись. Нечётное число записей отменяет исходное действие; чётное число записей позволяет ему разрешиться. Super Neigh тоже считается одной записью: его название и каталожный `cancel_priority` не изменяют арифметику цепочки.

**Реализация, зафиксированная предыдущим аудитом:** маршрутные и сервисные пути реакции различаются; общий сериализуемый стек цепочки и единый parity-resolver не подтверждены. Это продуктовое правило, а не утверждение о текущем поведении runtime.

**Открытая деталь:** спецификация отдельно ограничивает, какие карты могут отвечать на Super Neigh. Совместимость такого ограничения с pure odd/even требует точного контракта; до уточнения нельзя вводить скрытый вес или второй числовой критерий.

## 2. Маски / Трансформации

**Оригинал:** Pandamonium, Cat-astrophe, Otter Possibility, Poop Downgrade — карты, блокирующие способности единорогов, меняющие их тип или накладывающие запрет. Часто действуют «до разрешения других карт» (высший приоритет).

**Реализация:**
- `executor.ts`: **0 вхождений** `pandamonium`, `cat-astrophe`, `otter`, `poop`. 5 вхождений `Mask` — все в комментариях.
- `shared/types.ts`: ActionKind не содержит `transform`, `set_flag`, `block_ability`.

**Проблемы:**
- Механика маски не реализована ни на одном уровне исполнения.
- В ActionKind не хватает типов для трансформации/блокировки.
- Карты с масками из `unicorns.json` будут разыграны, но эффекты не сработают.

**Рекомендация:**
- Добавить в эффекты: `transform` (смена типа карты), `set_flag` (флаг блокировки), `block_unicorn` (запрет активации).
- В executor: обработчик `action.kind === 'transform'`.

---

## 3. Resolution Order (очередь приоритетов)

**Оригинал:** Карты разрешаются по приоритету (1 — наивысший). Некоторые карты (Pandamonium, Cat-astrophe) — «до разрешения других». При одновременных триггерах эффекты выполняются по приоритету. Эффект может быть отменён/предотвращён картой с бóльшим приоритетом.

**Реализация:**
- `executor.ts`: **0 вхождений** `isCancelled`, `isPrevented`, `cancelledActions`, `preventedActions`, `resolveCancel`, `resolvePrevent`.
- Нет очереди приоритетов. `goto_end_turn` есть (1 вхождение) — но он не для разрешения конфликтов.

**Проблемы:**
- При одновременных триггерах (`on_enter_stable` двух карт) порядок не определён.
- Карты с «предотвратить/отменить» нереализуемы без priority-системы.
- Система реакции не задаёт общий порядок разрешения триггеров; требуется отдельный общий resolver.

**Рекомендация:**
- Ввести `priority: 1|2|3|4|5` в эффекты.
- Добавить `resolveQueue`: перед выполнением группировать эффекты по триггеру, сортировать по priority.
- Добавить в ActionKind: `cancel` / `prevent`.

---

## 4. Nursery (Ясли)

**Оригинал:** Baby Unicorns находятся в Nursery (отдельная зона). При уничтожении, возврате в руку или жертвовании возвращаются в Nursery. Игрок берёт Baby из Nursery в стойло особым действием.

**Реализация:** ✅
- `unicornTypes.ts`: предикат `isNurseryOnly()` на `source_zone === 'nursery_only'`.
- Каждой Baby в `catalog.v2.json` проставлен `source_zone`.
- `routes/game.ts`: L10, L137, L153, L195, L203 — проверки `isNurseryOnly()`.
- При возврате/уничтожении Baby уходит в Nursery, а не в руку/сброс.

**Вывод:** Nursery реализована корректно. Изменений не требуется.

---

## 5. Hand Limit (Лимит руки)

**Оригинал:** Макс. 7 карт в руке. При превышении в конце хода — сброс до лимита. Black Lotus Downgrade уменьшает лимит.

**Реализация:**
- `API_CONTRACT.md`: `PendingAction.purpose = 'hand_limit'` — задекларирован.
- `useSocket.ts`: `resolve_pending` — может обрабатывать hand_limit.
- `game.ts` / `executor.ts`: **реализация не найдена** — нет проверки превышения при draw_card, нет принудительного сброса при end_turn, нет эффекта уменьшения handLimit.

**Статус:** ❌ (не реализован).

---

## 6. Победа (7 единорогов)

**Оригинал:** Первый собравший 7 единорогов в стойле побеждает.

**Реализация:** ✅
- `gameInstance.ts`: `getWinningScore()` = 7, `winScore()` с guard от RangeError при < 2 игроках.
- `routes/game.ts`: проверка победы при `/play` и `/endTurn`.
- `API_CONTRACT.md`: `winnerId`, `gameOver` в GameState.

---

## 7. Окно реакций / canReact

**Оригинал:** После розыгрыша карты — окно реакции. Противники могут сыграть карты-реакции (Neigh, Baby, Shield и т.д.). Окно открывается повторно после реакции.

**Реализация:**
- `canReactFlags.ts`: сервер вычисляет canReact флаги.
- `API_CONTRACT.md`: `PlayerState.canReact: boolean[]` — сервер передаёт клиенту.
- Клиент (`useSocket.ts` / `neighOptions.ts`): при получении `state_update` **не читает** `players[].canReact`. Вместо этого самостоятельно вычисляет реакции, фильтруя hand cards по `instant_subtype`.
- `AwaitChoiceModal.tsx`: модалка при `pending.kind === 'await_choice'` — работает.

**Проблемы:**
- Клиент игнорирует `canReact` от сервера → может показывать кнопку реакции, когда сервер её не ожидает → 400/BAD_REQUEST.
- `neighOptions.ts` дублирует серверную `canReactFlags.ts` → риск расхождения.

**Рекомендация:**
- В `GameRoom.tsx` добавить проверку `state.players[meIdx].canReact` перед показом кнопки реакции.
- Синхронизировать/убрать дублирующую логику из `neighOptions.ts`.

---

## 8. Разрешение цепочки реакций

**Продуктовое правило:** применяется только pure odd/even по числу принятых записей цепочки. Нечётная длина отменяет исходное действие, чётная — разрешает его. Обычная Отмена, Супер Отмена и Перемотка каждая добавляют ровно одну запись; имя карты и метаданные приоритета не создают дополнительных или виртуальных записей.

| Число записей | Результат исходного действия |
|---:|---|
| 0 | Разрешается |
| 1 | Отменяется |
| 2 | Разрешается |
| 3 | Отменяется |

Перемотка сохраняет специальное перемещение карты, заданное её правилом; это не изменяет вклад одной записи в чётность. Протест взаимодействует с целевой отменой по своим `special_targets`. Как именно успешный Протест изменяет состав уже созданной цепочки, исходное ТЗ описывает недостаточно; это нужно уточнить до реализации, не вводя отдельную арифметическую модель.

**Текущее состояние реализации:** предыдущий runtime-аудит обнаружил раздельные route/service-пути реакции. Этот раздел фиксирует целевую продуктовую семантику, а не подтверждает её наличие в runtime.

## 9. Маски (Pandamonium, Cat-astrophe, Otter Possibility, Poop Downgrade)

**Оригинал:** Карты-маски — ослабляющие (downgrade) карты, которые при входе в стойло накладывают блокирующий эффект. Pandamonium меняет тип цели на «панда», Cat-astrophe — на «кот», etc. Маски работают «до разрешения других карт» (приоритет 1). Заблокированный единорог не использует свои эффекты и не может быть целью чужих способностей. Маска активна, пока она сама в стойле.

### Блокировка `blocks_unicorn_effects`

```typescript
// routes/game.ts L565-569 — единственное использование:
// Правило Гипнорога: гасит тот соперник, у кого в стойле карта с blocks_unicorn_effects
function targetCheck(c: any): boolean {
  return c && (c.blocks_unicorn_effects === true);
}
```

- `executor.ts`: **0 вхождений** `blocks_unicorn_effects`. Движок карт не проверяет этот флаг.
- Флаг влияет только на выбор цели Гипнорога, не на выполнение эффектов.

### Существующая защита (статическая)

| Флаг | executor.ts строка | Действие | Статус |
|---|---|---|---|
| `cannot_be_targeted` | L303, L319 | `isActionPossible` и `isTargetableFor` возвращают false для hostile действий | ✅ работает, но **статический** — задан в JSON карты, не накладывается эффектом маски |
| `immune: string[]` | L298, L321 | Массив action kind, от которых карта защищена (steal, destroy…) | ✅ работает, **статический** — в данных карты |
| `neighproof` (тег) | L321 | Дополнительная защита от кражи | ✅ работает, **статический** |
| `cannot_be_neighed` | L1053 (game.ts) | Uncounterable при реакции | ✅ работает, но не в executor |

### Чего нет для масок

| Требование маски | Необходимый механизм | Статус в коде |
|---|---|---|
| «Поменять тип цели» (unicorn → panda) | `action.kind: 'transform'` с параметром `toType:` | ❌ нет такого ActionKind |
| «Заблокировать эффекты цели» | Проверка `blocks_unicorn_effects` в цикле `executeAction` | ❌ 0 вхождений в executor |
| «Цель не может быть выбрана» | `set_flag: { flag: 'cannot_be_targeted', duration: 'while_source_in_stable' }` | ❌ set_flag нет; cannot_be_targeted — статика |
| «Снять маску» | `remove_flag` или `cleanse` | ❌ нет |
| «Приоритет 1 (до других)» | `priority: 1` в эффекте | ❌ нет priority в Action/Effect |

### Рекомендация по реализации

1. **Добавить `action.kind: 'set_flag'`**:
   ```typescript
   { kind: 'set_flag', flag: 'cannot_be_targeted', value: true,
     duration: 'while_source_in_stable', sourceCardId: 'self' }
   ```
   Executor: при исполнении `set_flag`, установить флаг на карте-цели. При `sourceCardId` уходе из стойла — снять флаг.

2. **Добавить `action.kind: 'transform'`**:
   ```typescript
   { kind: 'transform', toType: 'downgrade', toSubtype: 'panda',
     duration: 'while_source_in_stable', sourceCardId: 'self' }
   ```
   Executor: меняет `card.type` и `card.subtype` цели. При уходе источника — восстанавливает оригинал.

3. **Проверка `blocks_unicorn_effects` в executor**:
   В цикле `executeAction` (или на входе в `executeAction`) проверять: если у цели есть карта с `blocks_unicorn_effects` в стойле, эффект не применяется (кроме собственных эффектов этой карты-блокировщика).

4. **`cannot_be_targeted` как динамический флаг**:
   В `isTargetableFor` (L303, L319) добавить проверку не только статического `card.cannot_be_targeted`, но и динамического `card.flags?.cannotBeTargeted`, устанавливаемого эффектом `set_flag`.

5. **ActionKind для масок**: добавить в `shared/types.ts`:
   ```
   'transform' | 'set_flag' | 'remove_flag' | 'cleanse'
   ```

---

## 10. Исключения — аннотированный порядок доработок

Каждая строка таблицы содержит ссылку на код, обосновывающую приоритет.

| # | Задача | Обоснование кодом | Файл:Строка |
|---|---|---|---|
| 1 | **Единый pure odd/even resolver** | Runtime должен считать принятые записи цепочки; отдельная весовая модель не является частью продуктового правила | `routes/game.ts` `server/src/gameService.ts` |
| 2 | **Расширение ActionKind (42→58+) + TRIGGERS (13→19)** | 29 kind исполняется, но ActionKind union в shared/types.ts неполон; TRIGGERS не принимают while_in_stable (24 карты), on_opponent_*, on_leave_stable | `shared/types.ts` `models/Card.ts` `executor.ts:29kind` |
| 3 | **Маски / трансформации (set_flag, transform)** | 0 вхождений pandamonium/cat-astrophe/transform; blocks_unicorn_effects только в game.ts L565; cannot_be_targeted статический | `executor.ts L303` `game.ts L565-569` |
| 4 | **Resolution order (priority в эффектах)** | 0 isCancelled/isPrevented; нет сортировки эффектов по priority; при on_enter_stable двух карт порядок не определён | `executor.ts` |
| 5 | **canReact на клиенте** | PlayerState.canReact не читается; neighOptions.ts дублирует серверную canReactFlags.ts → кнопка 400 | `client/.../neighOptions.ts` `canReactFlags.ts` |
| 6 | **skip_phase / goto_end_turn для цели** | goto_end_turn 1 вхождение в executor L1566; 0 skip_phase; нет пропуска хода для другого игрока | `executor.ts L1566` |
| 7 | **Hand Limit (force_discard + handLimit эффект)** | handLimit в контракте только; draw_card не проверяет лимит; end_turn не сбрасывает; Black Lotus не реализован | `routes/game.ts` `executor.ts` |

### Обоснование строк

**Строка 1.** Целевой контракт — считать принятые записи цепочки, а не суммировать вес карт. Предыдущий runtime-аудит описывал отдельные route/service-пути; требуется отдельная проверка и реализация общего parity-resolver. Документ не утверждает, что pure odd/even уже работает в игре.

**Строка 2.** Executor исполняет 29 разных `action.kind`, включая **draw, pull, force_discard, return_to_hand**, но `shared/src/types.ts` не включает их в union `ActionKind`. Mongoose `Card.ts` TRIGGERS enum = 13 значений, а в каталоге встречаются 19. Без расширения схемы карты с `while_in_stable` не сохранятся в БД.

**Строка 3.** `blocks_unicorn_effects` — единственный флаг блокировки, проверяется только в правиле Гипнорога (`game.ts L565`, функция `targetCheck`). В `executor.ts` этот флаг не обрабатывается, поэтому маски (Pandamonium, Cat-astrophe, Poop) при входе в стойло не блокируют эффекты цели. `cannot_be_targeted` есть, но статический — задаётся в JSON карты, не накладывается эффектом маски. **Влияет на ~10 карт каталога v2.**

**Строка 4.** `isCancelled`, `isPrevented`, `resolveCancel`, `resolvePrevent` — 0 вхождений в executor и game.ts. Нет очереди приоритетов: при одновременном входе двух карт в стойло (`on_enter_stable`) порядок их выполнения не определён. Единый parity-resolver в runtime не подтверждён; целевой контракт изложен в §8.

**Строка 5.** `neighOptions.ts` на клиенте фильтрует hand cards по `instant_subtype === 'neigh | super_neigh'`. Это дублирует серверную логику `canReactFlags.ts`. Если сервер не добавит флаг, клиент покажет кнопку → 400. `PlayerState.canReact` из state_view не читается.

**Строка 6.** Один вызов `goto_end_turn` в executor (L1566) — в `executeAction`. `skip_phase` и `skipPhase` = 0 вхождений. Нет пропуска отдельной фазы (только целиком goto_end_turn). Нет пропуска хода для другого игрока (targetPlayerId + goto_end_turn).

**Строка 7.** `PendingAction.purpose = 'hand_limit'` есть в контракте, но `routes/game.ts` не проверяет `player.hand.length > handLimit` после `draw_card`, и `end_turn` не форсирует сброс. Black Lotus как эффект-ограничитель — отсутствует.

---

---

## 11. Система мгновенных карт и окон реакции (Reaction Window)

> **Продуктовое решение Аналитика, 18.11.2026:** для разрешения цепочки применяется только pure odd/even по числу принятых записей. Весовая/пороговая альтернатива не используется. Открытые вопросы о целевых эффектах карт перечислены отдельно и не меняют это правило.

*Принято: ТЗ `reaction_rules.md` от 18.11.2026, раздел «Этап 0 — первичное задание для Data Architect».*

### 11.1. Терминология

| Термин | Определение |
|---|---|
| **Событие (Event)** | Действие в игре (розыгрыш карты, срабатывание эффекта, уничтожение), которое может быть перехвачено реакцией. |
| **Окно реакции (Reaction Window)** | Временной интервал после события, в течение которого игроки могут сыграть мгновенные карты (или активировать способности с `source_zone: "stable"`) для отмены, перенаправления или модификации этого события. |
| **Цепочка (Chain)** | Последовательность отмен, выстроенных друг за другом. Каждая отмена открывает новое окно реакции. |
| **Отмена (Cancel / Neigh)** | Инстант-карта, отменяющая розыгрыш карты-цели и отправляющая её в сброс. |
| **Супер отмена (Super Neigh)** | Отмена; одна принятая карта добавляет одну запись в цепочку, как и любая другая учитываемая реакция. |
| **Перемотка (Rewind)** | INSTANT-карта; отменяет карту-цель, но не сбрасывает её, а кладёт наверх колоды владельца. |
| **Протест (Protest)** | UPGRADE-карта; отменяет Отмену или Супер отмену и возвращает её в руку владельца, запрещая владельцу играть отмены до конца хода. |
| **Хранилище (Stable)** | Постоянная способность (карта в стойле). Может реагировать как реакция-триггер (`source_zone: "stable"`). |

### 11.2. Когда открывается окно реакции

Окно реакции открывается **после валидации действия, но до его исполнения**:

1. Игрок разыгрывает карту (или срабатывает эффект, или начинает ход).
2. Движок **валидирует**: есть ли ресурсы, правильная ли цель, не заблокировано ли действие.
3. Если у кого-либо из других игроков есть доступная реакция (карта в руке или эффект в стойле), чьи `on_event` совпадают с текущим событием, **открывается окно реакции** на 5 секунд.
4. Игроки могут сыграть ровно **одну** реакцию за окно.
5. Если сыграна реакция типа `cancel` / `super_cancel` / `rewind` / `protest` — создаётся **новое окно** (продолжение цепочки).
6. Если все пасуют (таймер истёк) — цепочка разрешается: нечётная длина → оригинал отменён; чётная → оригинал проходит.

**Исключение:** Реакции с флагом `does_not_chain: true` (например, Сачок, Удочка, Бронижелет, Имитация, Хронорог) не открывают нового окна — применяются до разрешения цепочки. Такие реакции не отменяют исходное действие: они либо предотвращают его напрямую (`prevent_action`), либо добавляют побочный эффект (`add_side_effect`), оставляя исходное событие разрешаться.

### 11.3. Цепочки отмен и правило чётности (Odd/Even)

**Принятое правило (pure odd/even):** длина цепочки — число принятых реакций, добавленных в неё. Нечётная длина отменяет исходное действие, чётная длина разрешает его. Каждый `cancel`, `super_cancel` или `rewind` добавляет ровно одну запись; название карты и её метаданные не создают дополнительных или виртуальных записей.

```typescript
function resolveChain(chain: ChainEntry[]): { originalResolved: boolean } {
  const isOdd = chain.length % 2 !== 0;
  // Перемещение каждой карты цепочки определяется её reaction_kind.
  return { originalResolved: !isOdd };
}
```

| Цепочка | Длина | Результат для оригинала |
|---|---:|---|
| Пустая | 0 | Разрешается |
| Neigh | 1 | Отменяется |
| Neigh → Neigh | 2 | Разрешается |
| Neigh → Super Neigh | 2 | Разрешается по pure odd/even |
| Neigh → Rewind | 2 | Разрешается; перемещение Rewind определяется её отдельным правилом |
| Одна Rewind | 1 | Отменяется; перемещение Rewind определяется её отдельным правилом |

**Граница решения:** это правило определяет только итог исходного действия. Требования о том, какие карты имеют право отвечать на Super Neigh и как успешный Protest меняет уже накопленную цепочку, в исходном ТЗ описаны неоднозначно. Они остаются открытыми до уточнения и не дают основания менять подсчёт чётности.

### 11.4. Типы реакций (reaction_kind)

| `reaction_kind` | Что делает движок | `cancel_priority` | Участвует в odd/even |
|---|---|---|---|
| `cancel` | Добавляет одну карту в `chain` (отмена). | — | Да |
| `super_cancel` | Добавляет одну запись в `chain`; учитывается по тому же pure odd/even правилу. | — | Да |
| `rewind` | Добавляет одну запись в `chain`; перемещение карты определяется отдельным правилом Rewind. | — | Да |
| `protest` | Применяет специальный эффект к целевой `cancel`/`super_cancel`; влияние на состав цепочки требует уточнения. | — | Зависит от уточнённого контракта |
| `redirect_target` | Меняет цель оригинального события. | — | Нет |
| `prevent_action` | Отменяет оригинальное действие полностью. | — | Нет |
| `steal_target` | Забирает цель оригинального действия. | — | Нет |
| `intercept_card` | Забирает оригинальную карту и разыгрывает её от имени реактора. | — | Нет |
| `copy_effect` | Применяет эффект оригинальной карты на реактора. | — | Нет |
| `add_side_effect` | Добавляет побочный эффект (например, карту в стойло). | — | Нет |
| `replace_action` | Заменяет действие на другое. | — | Нет |
| `skip_phase` | Пропускает фазу. | — | Нет |
| `silence_effect` | Отменяет эффект единорога (Гипнорог). **Без окна реакции на себя.** | — | Нет (bypassChain) |
| `pay_to_cancel` | Отменяет действие за плату (Колядующий). | — | Нет |

### 11.5. Список событий (on_event)

| Событие | Источник | Условие триггера |
|---|---|---|
| `on_play_unicorn` | `playCard` | `type === 'unicorn'` |
| `on_play_upgrade` | `playCard` | `type === 'upgrade'` |
| `on_play_downgrade` | `playCard` | `type === 'downgrade'` |
| `on_play_spell` | `playCard` | `type === 'magic'` |
| `on_play_instant` | `playCard` | `type === 'instant'` |
| `on_effect_destroy` | `executeAction` | `kind === 'destroy'` |
| `on_effect_sacrifice` | `executeAction` | `kind === 'sacrifice'` |
| `on_effect_steal` | `executeAction` | `kind === 'steal'` |
| `on_effect_draw` | `executeDraw` | `kind === 'draw'` |
| `on_effect_unicorn` | `activateEffect` | Эффект единорога (любой) |
| `on_enter_stable_unicorn` | `executeAction` | Вход единорога в стойло (для Гипнорога) |
| `on_turn_start_would` | `startTurn` | До фазы добора |
| `on_opponent_play_against_you` | `playCard` | Если `target_player === self` |

### 11.6. Ограничения на intercept_card / Франкенрог vs Троянский конь

| Механика | Подмножество | Основание |
|---|---|---|
| **Троянский конь** | `on_event: ["on_play_unicorn"]` | Только Единороги. `source_zone: "stable"` |
| **Франкенрог** | `on_event: ["on_play_unicorn", "on_play_upgrade", "on_play_downgrade", "on_play_spell"]` | Любая карта, кроме INSTANT. `source_zone: "stable"` |

**Ключевое отличие:** Франкенрог может перехватить Улучшение, Штраф или Заклинание. Троянский конь — только Единорогов. **Оба не могут** перехватить INSTANT-карты: это гарантируется отсутствием `on_play_instant` в списке `on_event` (см. JSON), а не отдельным ограничением.

### 11.7. Гипнорог (silence_effect)

| Свойство | Значение |
|---|---|
| `reaction_kind` | `silence_effect` |
| `source_zone` | `stable` |
| `on_event` | `["on_effect_unicorn", "on_enter_stable_unicorn"]` |
| `cost` | `{ kind: "discard", quantity: 1, target: "self" }` |
| `immune_to_cancel` | `true` |
| `bypass_chain` | `true` |

**Порядок срабатывания Гипнорога (два окна):**

**Окно A — на розыгрыш (`on_play_unicorn`):**
1. Игрок A разыгрывает единорога с эффектом.
2. Открывается окно реакции `on_play_unicorn`.
3. Игрок B может сыграть Neigh (отменяет всю карту) или **активировать Гипнорога** (отменяет только эффект).

**Окно B — на вход в стойло (`on_enter_stable_unicorn`):**
4. Если окно A закрыто (никто не сыграл Neigh/Гипнорог, все пасуют), единорог входит в стойло.
5. Открывается **второе окно** на событие `on_enter_stable_unicorn`.
6. Игрок B может активировать Гипнорога, чтобы отменить эффект `on_enter_stable` (если такой есть у карты).
7. Если и в этом окне никто не реагирует — эффект единорога исполняется.

**В обоих окнах, если Гипнорог активирован:**
   - Игрок B **обязан** сбросить 1 карту из руки (если карт нет — Гипнорог не входит в `availableOptions`).
   - Эффект единорога отменяется (не выполняется).
   - **Окно реакции на самого Гипнорога не открывается** (`bypass_chain: true`).
   - Игроку A отправляется уведомление: *«Ваш эффект отменён Гипнорогом!»*

### 11.8. Протест vs Супер отмена

| Сценарий | Результат |
|---|---|
| Супер отмена → Протест | Протест отменяет Супер отмену. Супер отмена возвращается в руку владельца. |
| Протест → Neigh (соперника) | Протест не блокирует Neigh, так как Протест работает только против отмен владельца Протеста. |
| Игрок Б сыграл Neigh → Игрок В с Протестом сбрасывает карту → Neigh возвращается в руку Б | Протест успешен. Игрок Б не может играть отмены до конца хода. |

**Ограничение:** `on_event: ["on_play_instant"]` — Протест реагирует на розыгрыш INSTANT-карты (Отмены, Супер отмены), а не на сам факт отмены. Это означает, что окно Протеста открывается, когда игрок пытается разыграть Отмену/Супер отмену, **до** того как она попадёт в цепочку.

### 11.9. Карты с `reaction_rules` — сводка (data-driven)

> **Сверка каталога 18.11.2026:** ниже перечислены найденные карты и их фактические ID/имена. Не найденные карты отмечены как пробел каталога; это само по себе не означает решения исключить их из продукта:
> - §5.8 **разделён на две карты** (уточнение Даниила 18.11.2026): **Имитация** (`simulation_instant`) и **Хронорог** (`chronocorn_ultimate`). Раньше обе карты описывались одной записью; это было ошибкой — Имитация реагирует только на розыгрыш Единорога и добавляет Обычного единорога в стойло, Хронорог реагирует на розыгрыш любой карты соперника и входит в стойло сам со своим `on_enter_stable: discard 1`.
> - §5.5 Redirection — существует как `redirection_spell` (type: magic, on_event: `on_effect_destroy`).
> - §5.6 Сачок (Sack) — `prevent_action` на `on_effect_sacrifice`. Соответствует `intervention_instant` (Вмешательство) в каталоге.
> - §5.7 Удочка (Sash) — `steal_target` на `on_effect_steal`. Отдельной записи в каталоге не найдено; Redirection не считается подтверждённой заменой. Нужность карты и её точное соответствие требуют решения владельца продукта.
> - §5.13 Сундучок (Chest) — `replace_action` на `on_effect_draw`. В каталоге представлен как `mimic_instant` «Сундук с ловушкой» (Mimic); эффект совпадает с ТЗ. Различие только в русском названии: ТЗ «Сундучок», каталог «Сундук с ловушкой».
> - §5.14 Ракета (Rocket) — `skip_phase` на `on_turn_start_would`. Запись в каталоге не найдена; включение в текущий игровой набор не решено.
> - §5.18 Колядующий (Caroling Unicorn) — `pay_to_cancel` на `on_opponent_play_against_you`. Запись в каталоге не найдена; включение в текущий игровой набор не решено.

| id | name_ru | name_en | type | reaction | §5 в ТЗ |
|---|---|---|---|---|---|
| `neigh_instant` | Отмена | Neigh | instant | cancel | 5.1 |
| `super_neigh_instant` | Супер отмена | Super Neigh | instant | super_cancel | 5.2 |
| `rewind_instant` | Перемотка | Rewind | instant | rewind | 5.3 |
| `protest_upgrade` | Протест | Protest | upgrade | protest | 5.4 |
| `redirection_spell` | Перенаправление | Redirection | magic | redirect_target (только destroy) | 5.5 |
| `intervention_instant` | Вмешательство | Intervention | instant | prevent_action (на sacrifice) | 5.6; `active:false`, `deck_count:0` по ранее принятому решению |
| `simulation_instant` | Имитация | Simulation | instant | add_side_effect (на `on_play_unicorn`) | 5.8 |
| `chronocorn_ultimate` | Хронорог | Chronocorn | ultimate_unicorn | add_side_effect (на любой `on_play_*` соперника; входит в stable, затем `on_enter_stable: discard 1`) | 5.9 |
| `unicorn_net` | Unicorn Net | Unicorn Net | instant | prevent_action (на `on_effect_sacrifice`) | 5.6 |
| `absorb_and_reflect_instant` | Поглощение и отражение | Absorb and Reflect | instant | copy_effect (на spell) | 5.10 |
| `bulletproof_vest_instant` | Бронижелет | Bulletproof Vest | instant | prevent_action (на destroy) | 5.11 |
| `destabilize_instant` | Дестабилизация | Destabilize | instant | redirect_target (на upgrade/downgrade) | 5.12 |
| `mimic_instant` | Сундук с ловушкой | Mimic | instant | replace_action (на draw) | 5.13 |
| `hypnocorn_magic` | Гипнорог | Hypnocorn | magical_unicorn | silence_effect | 5.15 |
| `trojan_unicorn_magic` | Троянский конь | Trojan Unicorn | magical_unicorn | intercept_card (только unicorn) | 5.16 |
| `frankenunicorn_ultimate` | Франкенрог | Frankenunicorn | ultimate_unicorn | intercept_card (кроме instant) | 5.17 |

> **Unicorn Net (`unicorn_net`) — расхождение с ТЗ, требует решения владельца продукта.** Оригинальный текст карты: «when any player tries to SACRIFICE or DESTROY a card» (жертвоприношение **или** уничтожение). В ТЗ §5.6 и в каталоге зафиксирован только `on_effect_sacrifice`. Уничтожение из реакции исключено намеренно: `prevent_action` на `on_effect_destroy` пересекается по смыслу с Бронижелет (§5.11, `bulletproof_vest_instant`) и создаёт двойную защиту одного события — это ломает учёт цепочки и баланс. Если решим вернуть destroy — нужно отдельное продуктовое решение и отдельная запись в §5.
> **Unicorn Net — семантика side_effect.** В ТЗ указан `kind: "return_sacrificed_to_hand"`, такого `kind` в `docs/effect-vocabulary.md` нет. В каталоге использован существующий `return_to_hand` с `target: "sacrificed_card_owner"`: предотвращённая карта возвращается в руку её владельца, а не в руку владельца Unicorn Net. Это ближайший допустимый `kind`; если нужна точная семантика ТЗ — Аналитику добавить `return_sacrificed_to_hand` в словарь (`BLOCKED` по новым `kind`).

---

*Проверено: executor.ts, routes/game.ts, gameInstance.ts, API_CONTRACT.md, useSocket.ts, canReactFlags.ts, unicornTypes.ts, shared/types.ts, models/Card.ts*
*Дата: 11.11.2026; точечное обновление §11.2, §11.9 — 18.11.2026 (split §5.8 на Имитацию и Хронорога, добавлен Unicorn Net)*

## Architecture Decisions for Reaction Windows V2 — superseded proposal

> Исторический proposal; финальные решения находятся ниже в **Architecture Decisions for Reaction Windows V2 — Final** и имеют приоритет.

Принято Даниилом 19.11.2026 для этапа V7-4 A. Это целевые архитектурные решения для будущей реализации, а не утверждение, что текущий runtime уже их обеспечивает.

1. **Boundary — процессная гарантия.** Exactly-once гарантируется только внутри живого процесса. Crash recovery, durable storage, восстановление после падения сервера и exactly-once доставка событий вне scope и требуют отдельной будущей задачи.
2. **Atomicity — рабочая копия и commit под per-game mutex.** Под блокировкой проверить ожидаемое окно, revision и права; выполнить шаг на изолированной копии state/pending/FIFO/continuation/logs; накопить внешние события в локальном буфере. При ошибке отбросить копию. При успехе атомарно заменить запись партии и увеличить revision. До commit запрещены `EventBus.emit`, `socket.emit` и HTTP-ответ. Publish разрешён только после commit. Consumers дедуплицируют событие по ключу `rootId + windowId + revision` (то есть только событие с уже обработанным tuple не применяется повторно); это не обещает durable exactly-once доставку.
3. **Dispatcher — последовательное разрешение.** В V2 обход останавливается на первом открытом окне; продолжение — после его решения, ожидающие окна обрабатываются FIFO. Это намеренное изменение старой семантики, где `dispatchTrigger` продолжал обход после создания окна (ранее `executor.ts:648–699`); изменение допустимо, поскольку игра не в production.
4. **Ошибки/компенсация.** Ошибка до commit/publish приводит к полному отказу от рабочей копии. Уже опубликованные события не откатываются; повторы отсекаются consumer-дедупликацией по ключу выше. Компенсация ранее отправленного события, durable compensation и восстановление после падения не входят в контракт.
5. **Nested windows.** Вложенные окна в этом этапе запрещены. Если реакция пытается открыть второе окно до завершения текущего — вернуть явный отказ `BLOCKED/400` до изменения живого state. Поддержка вложенных окон — отдельный backlog-этап со своим контрактом.
6. **Обязательный side-effect audit.** До кода Бэкенд выполняет read-only аудит всех мутаций на путях direct `playCard` и `performPlayNow`: живые ссылки `entry.state`, callbacks, EventBus listeners, таймеры и route/socket side effects; в частности внешние эффекты, связанные с `routes/game.ts:907–918`. Цель — доказать отсутствие висящих ссылок и публикации до commit при isolated-copy + atomic replacement. Отчёт аудита — часть handoff. Если изоляция любого пути не доказуема, этот путь явно отказывает в suspend/resume до отдельного этапа.
7. **Scope путей.** Первая реализация ограничена `direct playCard` и `performPlayNow`. `playWithTargets` переносится в следующий этап; пока допускается явный `BLOCKED/400`, если аудит не доказывает изоляцию side effects. Не расширять scope без отдельного решения.

**Порядок работ:** (a) side-effect audit; (b) приёмка отчёта; (c) код только для двух согласованных путей; (d) после первых backend-коммитов — независимые round-trip и гонки Тестировщиком; (e) синхронизация конкретных payload/status с `docs/API_CONTRACT.md`.


## Architecture Decisions for Reaction Windows V2 — Final

**Финальные решения Даниила от 19.11.2026. Этот раздел заменяет любые противоречащие ему более ранние предложения V2 в этом документе, `MEMORY.md` и `API_CONTRACT.md`.** Это целевой runtime-контракт; он не утверждает, что реализация уже существует.

1. **Единица pre-draw.** Одна draw-attempt — одна карта одному получателю; при `quantity > 1` каждая карта создаёт отдельное окно. Пустая колода сначала решафлится, до dispatch; сам решафл окна не создаёт. `quantity` допускает только целые значения. Дробное количество и его нормализация вне scope; preflight отказывает до мутации.
2. **Атомарность в живом процессе.** Для каждой игры используется per-game mutex и рабочая копия state на шаг. Ошибка до публикации отбрасывает копию, не меняет живое состояние и не публикует события. Успешный шаг атомарно коммитит рабочую копию и revision; внешние события/ответы публикуются только после commit. Crash recovery, durable storage и восстановление после падения процесса явно вне scope.
3. **Проверка триггеров и nested windows.** Условия `condition` и `while_source_in` вычисляются по актуальному state в момент достижения кандидата, а не по снимку списка кандидатов. Реакция, которая пытается открыть вложенное окно, получает отказ до мутации.
4. **ContinuationV2 JSON envelope.** Принять предложенную Бэкендом схему без переименования полей: `version`, `frameId`, `gameId`, `operationId`, `stateRevision`, `catalogRevision`, `windowId`, `windowRevision`, `deadlineMs`, `status`, `root`, `stage`, `effect`, `draw`, `trigger`, `context`, `finalizer`, `outcome`. Формы вложенных объектов, перечисления стадий/статусов, nullability и zero-based cursors соответствуют read-only спецификации Backend от 19.11.2026. Только JSON-safe plain objects/arrays/primitives, `null` вместо `undefined`; никаких ссылок, callbacks, bus или таймеров. Consumer dedup key: `(gameId, frameId, windowId, windowRevision, stateRevision)`.
5. **Ошибки и stale.** Ошибка до publish откатывает рабочую копию и не выдаёт событий. Ошибка после publish переводит continuation в `status: failed`, оставляя диагностируемое состояние без rollback уже опубликованного эффекта. Просроченный ответ или проигравший гонку resolve возвращает HTTP `409 stale` и не мутирует состояние.
6. **Узкий preflight scope.** Разрешён только эффект `kind: draw` с целым `quantity`. Все прочие эффекты, стоимости, cancel и sacrifice в этом этапе отказываются до первой мутации. Никакого расширения scope по предположению.
7. **Enter-trigger и остальные trigger-окна.** `on_enter_stable` и любые trigger-окна в первой реализации запрещены, кроме обязательного pre-draw окна `on_opponent_would_draw` по §450: оно применяется к каждой попытке `kind: draw`, включая draw внутри эффекта. Preflight должен отказать до мутации при попытке открыть любое иное запрещённое окно. Поддержка enter-trigger — отдельный следующий этап.

**Минимальный цикл попытки:** проверить/preflight до мутаций; при пустой колоде выполнить решафл; перед выдачей одной карты одному получателю dispatch pre-draw; остановить root на окне; после валидного resolve продолжить ту же попытку без повторного dispatch; каждую следующую карту — как отдельную попытку/окно. Количество — целое. Условия кандидата перепроверяются на актуальном состоянии при достижении.

**Пути этапа A:** runtime ограничен direct `playCard` и `performPlayNow`; `playWithTargets` отвечает явным `BLOCKED/400` до отдельного этапа. Backend-аудит принят как read-only основание; runtime и гейты ещё должны быть независимо проверены. После Backend Тестировщик покрывает round-trip сериализации V2, гонку manual/timeout, повторный `windowId`, несколько получателей, swap-refusal, и отказы по ограничениям scope и enter-trigger.


## Coordinator Contract V1

**Решение Даниила от 19.11.2026.** Этот раздел — актуальный контракт координации gameplay writers и заменяет противоречащие прежние планы этапа A и архитектурные рекомендации о транзакционности. Это целевая спецификация: она не означает, что runtime или REST/socket payloads уже реализованы.

1. **Обязательный coordinator.** Единая точка сериализации по `gameId` реализуется через `server/src/engine/gameTransaction.ts` + `server/src/gameStore.ts`. Каждый gameplay write в заявленном runtime scope обязан проходить через coordinator; прямые, не подключённые writers не получают от него гарантий. Mutex действует только внутри одного Node.js процесса.
2. **Pending claim.** У каждого pending есть уникальный `pendingId` и `revision` (revision game entry, к которой относится открытое окно). Manual resolve и timeout атомарно пытаются claim-ить тройку `(gameId, pendingId, revision)` под coordinator. Победитель переводит окно в `status: 'resolving'` и может продолжить resolve ровно один раз. Проигравший/устаревший manual request получает HTTP `409` с машинным кодом `stale_pending`; проигравший timeout становится stale и не выполняет resolve. Повторного resolve нет. Это single-winner для обработки, не exactly-once доставка событий.
3. **Commit → publish.** Под per-game mutex операция выполняется на изолированной working copy и собирает ordered event batch. Сначала commit заменяет game entry и увеличивает revision; у открываемого pending фиксируется его `revision`. Только после commit публикуются socket/EventBus события. Ошибка listener после commit — ошибка доставки, а не rollback уже committed state; внешние эффекты не выдаются за атомарно откатанные.
4. **Этап A.1 — coordinator без gameplay.** Реализовать coordinator, revision/generation и pending claim как отдельный инфраструктурный модуль; gameplay не подключать. Добавить проверки сериализации, отклонённой операции без изменения live entry, invalidation lease при replace/delete и ровно одного победителя manual-vs-timeout claim с `stale_pending` у проигравшего.
5. **Этап A.2 — узкий вертикальный срез.** Подключить `playCard`, используемый им `performPlayNow`, `resolvePendingNow` и timeout callback `schedulePendingResolution`. Пока этот срез не принят, остальные пути не подразумеваются покрытыми.
6. **Исключения до отдельных этапов.** На A.1/A.2 `playWithTargets` (`routes/game.ts:671–920`) отвечает явным `BLOCKED/400`; `turnStart`, `turnStart/activate`, `turnStart/choose` (`routes/game.ts:356–602`), `passDraw`, `discard`, `playWithWindow` (`routes/game.ts:999–1084`) не входят в coordinator scope и должны отказывать/stale до миграции на соответствующем этапе. `test/create` и `test/set` в `routes/testHelpers.ts` — тестовые hooks вне runtime. `gameInstance.ts`/`gameManager.ts` — legacy, не объединять с runtime store.
7. **Redirect admission в A.2.** `reactRedirect` same-actor auto-resolve пока не мигрируется: если redirect приводит к немедленному продолжению исходного play через `performPlayNow`, операция возвращает `BLOCKED/400` до расхода карты и любых изменений state/pending/logs/timers или публикации. Полная миграция redirect — отдельное решение после A.2. Отказной транспортный код `BLOCKED` допускается как специальное исключение из общего REST error shape; socket ack использует общий `{ok:false,code,message}` и документированный `SocketErrorCode` включает `BLOCKED`.
8. **Порядок и границы обещаний.** После A.2 — A.3: покрыть `turnStart`, `discard`, `passDraw`; после этого отдельно A.4 оценить `playWithTargets`. Не заявлять общую транзакционность, пока все писатели объявленного scope не мигрированы. Не обещаются crash recovery (in-memory Map; падение процесса теряет партию), exactly-once delivery (только at-least-once с consumer deduplication) или распределённая координация (только один процесс). Немаркированные/немигрированные writers остаются вне гарантии.

**API-следствие:** контракт pending включает `pendingId` и `revision`; проигравший resolve получает `409 stale_pending`. До появления runtime-кода документация описывает целевое поведение, а не подтверждённую возможность.
