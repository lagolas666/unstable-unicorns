# ТЗ: Система мгновенных карт и окон реакции (Data-Driven)

**Проект:** «Неудержимые единороги»
**Дата:** 18.11.2026
**Область:** `server/src/**`, `client/src/**`, `server/data/catalog.v2.json`, `docs/GAME_RULES.md`.
**Принцип:** **Полный запрет на хардкод имён карт в движке.** Поведение определяется полями JSON (`reaction_rules`).

---

## ⚠️ ЭТАП 0: Первичное задание для @Единорог Геймдизайнер

**До начала программирования** Геймдизайнер должен обновить документацию и JSON-каталог, чтобы Бэкенд не писал логику «с потолка».

1. **Обновить `docs/GAME_RULES.md`**: 
   - Описать механику **Reaction Window** (окна реакции).
   - Прописать правило **чётности (Odd/Even)** для цепочек Отмен.
   - Зафиксировать разницу между **Троянским конем** (только Единороги) и **Франкенрогом** (любая карта, *кроме* Отмен и Перемоток).
   - Уточнить работу **Гипнорога**: он требует сброса 1 карты из руки и может отменять эффект Единорога как при розыгрыше, так и при срабатывании `on_enter_stable`, если стек отмен уже прошел.
   - Уточнить, что **Протест** может отменять **Супер Отмену**.
2. **Обновить `server/data/catalog.v2.json`**:
   - Добавить массив `reaction_rules` для всех 14 мгновенных карт и карт с моментальными эффектами (Гипнорог, Троянский, Франкенрог, Колядующий) согласно спецификации ниже (§ 5).
   - Убедиться, что у карт с `reaction_rules` правильно заполнены поля `source_zone`, `cost` и `on_event`.

---

## 0. Краткое резюме (TL;DR)

1. Вводится понятие **Reaction Window** — временной интервал, открывающийся после попытки розыгрыша карты или срабатывания эффекта.
2. Окно открывается **только если** у кого-то есть карта или эффект, чьи `reaction_rules` совпадают с текущим `event`.
3. Поведение реакции полностью определяется полями JSON карты.
4. Разрешение цепочки зависит от чётности/нечётности карт в ней.

---

## 1. Расширение JSON-каталога (Data-Driven основа)

### 1.1. Новое поле `reaction_rules`

У каждой карты (в `catalog.v2.json`) появляется массив `reaction_rules`. Если массив пуст или отсутствует — карта не может реагировать.

```json
{
  "id": "neigh_01",
  "name": "Отмена",
  "type": "instant",
  "reaction_rules": [
    {
      "on_event": ["on_play_unicorn", "on_play_upgrade", "on_play_downgrade", "on_play_spell", "on_play_instant", "on_effect_destroy", "on_effect_sacrifice", "on_effect_steal", "on_effect_draw"],
      "reaction_kind": "cancel",
      "cancel_priority": 1,
      "cost": null
    }
  ]
}
```

### 1.2. Типы `reaction_kind` (движковые примитивы)

| `reaction_kind` | Что делает движок | Примечание |
| :--- | :--- | :--- |
| `cancel` | Добавляет карту в `chain` (Отмена). | |
| `super_cancel` | То же, но `cancel_priority: 2`. | Нельзя отменить обычной Отменой. |
| `rewind` | То же, но карта летит наверх колоды. | |
| `protest` | Отменяет `cancel` **или** `super_cancel`. Возвращает карту владельцу. | Блокирует Отмены у владельца до конца хода. |
| `redirect_target` | Меняет цель оригинального события. | Не участвует в odd/even. |
| `prevent_action` | Отменяет оригинальное действие полностью. | Бронижелет, Сачок. |
| `steal_target` | Забирает цель оригинального действия. | Удочка. |
| `intercept_card` | Забирает оригинальную карту и разыгрывает её от имени реактора. | Франкенрог, Троянский конь. |
| `copy_effect` | Применяет эффект оригинальной карты на реактора. | Проницание. |
| `add_side_effect` | Добавляет побочный эффект (например, карту в стойло). | Имитация, Хронорог. |
| `replace_action` | Заменяет действие на другое. | Сундучок. |
| `skip_phase` | Пропускает фазы. | Ракета. |
| `silence_effect` | Отменяет эффект единорога. **Без окна реакции на себя.** | Гипнорог. |
| `pay_to_cancel` | Отменяет действие за плату. | Колядующий. |

---

## 2. Матрица событий (движок)

| Событие | Источник | Логика |
| :--- | :--- | :--- |
| `on_play_unicorn` | `playCard` | `type === 'unicorn'` |
| `on_play_upgrade` | `playCard` | `type === 'upgrade'` |
| `on_play_downgrade` | `playCard` | `type === 'downgrade'` |
| `on_play_spell` | `playCard` | `type === 'magic'` |
| `on_play_instant` | `playCard` | `type === 'instant'` |
| `on_effect_destroy` | `executeAction` | `kind === 'destroy'` |
| `on_effect_sacrifice` | `executeAction` | `kind === 'sacrifice'` |
| `on_effect_steal` | `executeAction` | `kind === 'steal'` |
| `on_effect_draw` | `executeDraw` | `kind === 'draw'` |
| `on_effect_unicorn` | `activateEffect` | Эффект единорога |
| `on_enter_stable_unicorn` | `executeAction` | Вход единорога в стойло (для Гипнорога) |
| `on_turn_start_would` | `startTurn` | До фазы добора |
| `on_opponent_play_against_you` | `playCard` | Если `target_player === self` |

---

## 3. Модель данных (Server)

### 3.1. `PendingAction` (расширение)

```typescript
export interface PendingAction {
  kind: 'await_choice' | 'hand_limit' | 'reaction_window';
  actorId: string;
  chooserId: string;
  expiresAt: number;
  optional: boolean;
  reaction?: ReactionState;
}

export interface ReactionState {
  event: ReactionEvent;
  sourceCardId: string;
  sourceActorId: string;
  originalAction: Action | null;
  responders: ResponderInfo[];
  chain: ChainEntry[];
  currentResponderIndex: number;
  timeoutMs: number;
}

export interface ResponderInfo {
  playerId: string;
  availableOptions: ReactionOption[];
}

export interface ReactionOption {
  sourceType: 'hand_card' | 'stable_effect';
  sourceId: string;
  reactionKind: string;
  label: string;
  targetHint?: string;
  cost?: Cost;
}

export interface ChainEntry {
  reactionKind: string;
  actorId: string;
  sourceId: string;
  cancelPriority: number;
  targetChainIndex: number;
}
```

### 3.2. `GameState` (для клиента)

```typescript
export interface GameState {
  reaction?: {
    event: ReactionEvent;
    sourceActorId: string;
    sourceCardId: string;
    sourceCardName: string;
    currentResponderId: string;
    expiresAt: number;
    availableOptions: ReactionOption[];
    chainSummary: Array<{ reactionKind: string; actorId: string; label: string }>;
  } | null;
}
```

---

## 4. Алгоритм движка

### 4.1. Разрешение цепочки (Odd/Even)

```typescript
function resolveChain(gs: GameState, reaction: ReactionState): { originalResolved: boolean } {
  const chain = reaction.chain;
  const isOdd = chain.length % 2 !== 0;
  
  for (let i = 0; i < chain.length; i++) {
    const entry = chain[i];
    const isLast = i === chain.length - 1;
    
    if (isLast && entry.reactionKind === 'rewind') {
      moveToDeckTop(gs, entry.sourceId);
    } else {
      moveToDiscard(gs, entry.sourceId);
    }
  }
  
  return { originalResolved: !isOdd };
}
```

### 4.2. Обработка `silence_effect` (Гипнорог)

```typescript
if (option.reactionKind === 'silence_effect') {
  // Гипнорог требует сброса карты (cost)
  applyCost(gs, option.actorId, option.cost); 
  
  reaction.originalAction = null;
  
  // Отправляем уведомление игроку, чей эффект отменили
  sendNotification(gs, reaction.sourceActorId, "Ваш эффект отменен Гипнорогом!");
  
  return { originalResolved: false, bypassChain: true };
}
```

---

## 5. Специфика правил JSON для каждой механики

*(Геймдизайнер должен внести эти данные в `catalog.v2.json`)*

### 5.1. Отмена
```json
{
  "reaction_kind": "cancel",
  "cancel_priority": 1,
  "on_event": ["on_play_*", "on_effect_destroy", "on_effect_sacrifice", "on_effect_steal", "on_effect_draw"]
}
```

### 5.2. Супер Отмена
```json
{
  "reaction_kind": "super_cancel",
  "cancel_priority": 2,
  "on_event": ["on_play_*", "on_effect_destroy", "on_effect_sacrifice", "on_effect_steal", "on_effect_draw"]
}
```

### 5.3. Перемотка
```json
{
  "reaction_kind": "rewind",
  "cancel_priority": 3,
  "on_event": ["on_play_*", "on_effect_destroy", "on_effect_sacrifice", "on_effect_steal", "on_effect_draw", "on_play_instant"]
}
```

### 5.4. Протест
```json
{
  "reaction_kind": "protest",
  "on_event": ["on_play_instant"],
  "special_targets": ["last_chain_cancel", "last_chain_super_cancel"]
}
```

### 5.5. Перенаправление уничтожения/пожертвования
```json
{
  "reaction_kind": "redirect_target",
  "on_event": ["on_effect_destroy"],
  "target_hint": "any_stable",
  "does_not_chain": true
}
```

### 5.6. Сачок
```json
{
  "reaction_kind": "prevent_action",
  "on_event": ["on_effect_sacrifice"],
  "does_not_chain": true,
  "side_effect": { "kind": "return_sacrificed_to_hand", "target": "self" }
}
```

### 5.7. Удочка
```json
{
  "reaction_kind": "steal_target",
  "on_event": ["on_effect_steal"],
  "does_not_chain": true
}
```

### 5.8. Имитация / Хронорог
```json
{
  "reaction_kind": "add_side_effect",
  "on_event": ["on_play_unicorn"],
  "does_not_chain": true,
  "conditions": [ { "type": "hand_has_card", "filter": { "subtype": "basic_unicorn" } } ],
  "side_effect": { "kind": "add", "card_source": "self_hand", "filter": { "subtype": "basic_unicorn" }, "destination": "self_stable" }
}
```

### 5.9. Проницание (copy_effect)
```json
{
  "reaction_kind": "copy_effect",
  "on_event": ["on_play_spell"],
  "does_not_chain": true,
  "redirect_actor_to_self": true
}
```

### 5.10. Бронижелет
```json
{
  "reaction_kind": "prevent_action",
  "on_event": ["on_effect_destroy"],
  "does_not_chain": true,
  "side_effect": { "kind": "draw", "quantity": 1, "target": "self" }
}
```

### 5.11. Дестабилизация
```json
{
  "reaction_kind": "redirect_target",
  "on_event": ["on_play_upgrade", "on_play_downgrade"],
  "target_hint": "any_stable",
  "does_not_chain": true
}
```

### 5.12. Сундучок
```json
{
  "reaction_kind": "replace_action",
  "on_event": ["on_effect_draw"],
  "does_not_chain": true,
  "replacement": { "kind": "discard", "quantity": 1, "target": "original_actor" }
}
```

### 5.13. Ракета
```json
{
  "reaction_kind": "skip_phase",
  "on_event": ["on_turn_start_would"],
  "does_not_chain": true,
  "skip_phases": ["start", "draw"],
  "target": "original_actor"
}
```

### 5.14. Гипнорог (silence_effect)
```json
{
  "reaction_kind": "silence_effect",
  "source_zone": "stable",
  "on_event": ["on_effect_unicorn", "on_enter_stable_unicorn"],
  "immune_to_cancel": true,
  "bypass_chain": true,
  "cost": { "kind": "discard", "quantity": 1, "target": "self" }
}
```

### 5.15. Троянский конь (intercept_card)
```json
{
  "reaction_kind": "intercept_card",
  "source_zone": "stable",
  "on_event": ["on_play_unicorn"],
  "cost": { "kind": "sacrifice_self" },
  "does_not_chain": true
}
```

### 5.16. Франкенрог (intercept_card)
```json
{
  "reaction_kind": "intercept_card",
  "source_zone": "stable",
  "on_event": ["on_play_unicorn", "on_play_upgrade", "on_play_downgrade", "on_play_spell"],
  "cost": { "kind": "sacrifice_self" },
  "does_not_chain": true
}
```
*(Примечание: в `on_event` нет `on_play_instant`, поэтому Франкенрог не может перехватить Отмену или Перемотку).*

### 5.17. Колядующий (pay_to_cancel)
```json
{
  "reaction_kind": "pay_to_cancel",
  "source_zone": "stable",
  "on_event": ["on_opponent_play_against_you"],
  "cost": { "kind": "give_card_from_hand", "chooser": "self" },
  "does_not_chain": true
}
```

---

## 6. Таймеры и API Контракт

### 6.1. Таймеры
- `reactionTimeoutMs`: `3000 | 5000 | 10000 | 15000 | null` (default `5000`).
- Очистка в `closePending()` и `deleteGame()`.

### 6.2. Socket: Client → Server
```json
{
  "type": "reaction",
  "sourceType": "hand_card",
  "sourceId": "card_id_123",
  "targetPlayerId": "player_B"
}
```

### 6.3. Ошибки
| Код | Причина |
| :--- | :--- |
| `REACTION_WINDOW_EXPIRED` | Таймер истёк |
| `NOT_YOUR_REACTION` | `byPlayerId` ≠ `chooserId` |
| `INVALID_REACTION_SOURCE` | sourceId не входит в options |
| `INSUFFICIENT_COST` | Не хватает ресурсов на cost |

---

## 7. UI требования (Фронтенд)

1. **Подсветка руки:** Клиент смотрит на `state.reaction.availableOptions` и подсвечивает карты.
2. **Модалка реакции:** Отображает `availableOptions` с иконками и таймером.
3. **Уведомление о Гипнороге:** Если Гипнорог отменил эффект, у игрока, чей эффект отменили, должно всплыть сообщение (тост): *"Ваш эффект отменен Гипнорогом!"*.
4. **Цепочка:** Отображать `chainSummary` в углу экрана.

---

## 8. Тестовые сценарии (Тестировщик)

1. **Нет карт для реакции:** Окно не открывается, розыгрыш мгновенный.
2. **Odd/Even:** 1 отмена → оригинал отменён. 2 отмены → оригинал разрешён.
3. **Протест на Супер Отмену:** Игрок В применяет Протест на Супер Отмену игрока Б. Супер Отмена возвращается в руку Б. Б не может играть Отмены.
4. **Франкенрог vs Троянский:** 
   - Троянский не может перехватить Бонус (Штраф/Улучшение).
   - Франкенрог перехватывает Бонус.
   - Франкенрог не может перехватить Отмену.
5. **Гипнорог:**
   - Если у игрока нет карт в руке, Гипнорог не попадает в `availableOptions` (не хватает на cost).
   - Если срабатывает, игрок сбрасывает карту, эффект отменяется, летит уведомление.
   - Окно реакции на самого Гипнорога не открывается.
6. **Перемотка:** При нечётной цепочке летит наверх колоды.
7. **Настройка таймера:** В комнате `reactionTimeoutMs: 3000` → таймер 3 сек.