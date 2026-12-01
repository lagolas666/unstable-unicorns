# QA P3 — non-draw REST resolvePending rollback regression

**Дата:** 25.11.2026
**Статус:** На проверке у Аналитика

Добавлен `server/test/resolvePendingNonDrawTransaction.test.ts`. Тест создаёт партию, вручную ставит `trigger_effect` с generic `destroy` в pending и подтверждает его по настоящему REST endpoint `/resolvePending`. Spy вызывает исходный `executor.resolveEffect`, проверяет фактическое перемещение жертвы из stable в discard, а затем инжектирует ошибку после мутации.

Проверяем rollback: ответ REST — 500; тот же live game entry, state, pending, logs, revision и pending timer остаются неизменны; внешние socket-публикации отсутствуют. Для демонстрации проверки не полагается на поведение draw/deferredDraw.

## Проверки

- Целевой Jest: `npm --prefix server test -- --runInBand test/resolvePendingNonDrawTransaction.test.ts` — **exit 0**, 1 suite / 1 test PASS.
- Полный Jest: `npm --prefix server test -- --runInBand` — **exit 1**, 5 failed / 82 passed suites из 87; 12 failed / 698 passed / 4 skipped из 714 тестов. Новый тест PASS. Неуспехи находятся в ранее отмеченных Playtest MVP/flow контрактах, nested-sacrifice continuation (`v74ExecutorDrawTrigger`) и Mongo regression, которой требуется `MONGODB_TEST_URI`.
- TypeScript: `cmd /c "cd server && node_modules\\.bin\\tsc.cmd --noEmit"` — **exit 0**, без диагностик.
- `git diff --check` на рабочем дереве — чисто; новый файл проверен на trailing whitespace.

**Scope:** добавлен только новый тест. Код `server/src/**` и тесты/документация, меняемые другими агентами, не редактировались. Общий Jest остаётся красным по указанным независимым причинам; исправления вне зоны QA не выполнялись.
