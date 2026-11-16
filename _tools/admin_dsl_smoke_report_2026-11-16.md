# Smoke-отчёт: визуальные DSL-редакторы админки (Playwright Chromium)

- Дата: 2026-11-16; исполнитель: @Единорог Фронтенд; правок кода/данных нет.
- Команда: `_tools/.venv-playwright/Scripts/python.exe _tools/admin_dsl_smoke.py`
- Браузер: headless Chromium (Playwright, venv `_tools/.venv-playwright`), viewport 1440x900, networkidle.
- Итог проверок: **23 OK / 0 FAIL** из 23.

## Проверки

| # | Проверка | Результат | Детали |
|---|----------|-----------|--------|
| 1 | страница /admin загрузилась | OK |  |
| 2 | список карт отрендерился | OK | карт в списке: 10 |
| 3 | словарь: опций ТРИГГЕРА >= 19 | OK | n=20; примеры: Когда любого единорога жертвуют или уничтожают; При входе в стойло; При выходе из стойла; Когда соперник разыгрывает карту; Когда соперник играет «Нет!»; Когда соперник разыгрывает магическую карту |
| 4 | словарь: опций ДЕЙСТВИЯ >= 42 | OK | n=42 |
| 5 | draw: показывается «Количество» (conditional) | OK |  |
| 6 | кнопка «Добавить действие» активна для draw | OK |  |
| 7 | действие попало в группу | OK |  |
| 8 | группа добавлена (раздел «Эффекты карты») | OK |  |
| 9 | EffectChip «Взять 2» с иконкой (EffectChipsPanel) | OK | svg=1 |
| 10 | tooltip чипа | OK | Взять 2 · Из колоды в руку. · on_any_unicorn_sacrificed_or_destroyed |
| 11 | move: показываются «Из зоны»/«В зону»/«Область» | OK | «Из зоны» виден: True |
| 12 | copy_effects (fields:{}): «Количество» скрыто | OK |  |
| 13 | copy_effects (fields:{}): «Из зоны» скрыто | OK |  |
| 14 | неподдерживаемый kind: кнопка «Добавить действие» disabled | OK |  |
| 15 | неподдерживаемый kind: Alert «пока нет конструктора» виден | OK | Для действия «fake unsupported kind xyz» пока нет конструктора: выбрать его можно, но добавить в группу нельзя. Уже настроенные эффекты карты сохраняются без из |
| 16 | fallback: Alert warning о недоступном словаре | OK |  |
| 17 | fallback: список действий всё равно заполнился (>= 40) | OK | n=48 |
| 18 | диалог «Редактировать карту» открыт | OK | карта: MAGIC / A Cute Attack / Выбери другого игрока. DESTROY 3 Unicorn crds в thв plyer's Stble и положи 3 Bby Unicorn crds из Дет |
| 19 | JSON-режим по умолчанию (textarea эффектов) | OK | [] |
| 20 | в диалоге редактирования чипы существующих эффектов рендерятся | OK | чипов с иконками: 0 (0 допустимо, если у карты нет эффектов) |
| 21 | словарь в диалоге редактирования: опций действия >= 42 | OK | n=42 |
| 22 | редактирование: draw показывает «Количество» | OK |  |
| 23 | редактирование: «Текущая группа: 1 действий» | OK |  |

## Ошибки консоли (type=error)

- Failed to load resource: net::ERR_FAILED
- Failed to load resource: net::ERR_FAILED
- MUI: The popover component is too tall.
Some part of it can not be seen on the screen (31px).
Please consider adding a `max-height` to improve the user-experience.

## pageerror (необработанные исключения)

- нет

## HTTP >= 400

- нет

## Артефакты

- _tools/admin_dsl_smoke.py (скрипт)
- _tools/admin_dsl_smoke_artifacts/*.png (7 скриншотов)
- _tools/admin_dsl_smoke_results.json (машиночитаемые результаты)