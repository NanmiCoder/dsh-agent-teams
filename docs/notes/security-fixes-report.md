# Отчёт по исправлениям аудита безопасности (t5)

- Ветка: `fix/security-audit` (основа: `feat/dsh-0.4-compat`, коммит 5eb1a50)
- Исходный отчёт: `docs/notes/security-audit.md`
- Регресс-тесты: `scripts/security-fixes.test.mjs` (6 тестов, добавлен в цепочку `pnpm verify` как `verify:security-fixes`)

## Что исправлено

### SEC-1 (Medium) — привязка мутирующих web-маршрутов к principal

1. **Fail-closed principal** (`src/web-routes.ts`, `rejectAdmittedPeer`): ранее пир с **отсутствующим** `principal` проходил проверку (отклонялся только «доказанно не-owner»). Теперь допускается только `principal.kind === 'owner'`; отсутствующий/иной principal → 403 до вызова обработчика.
2. **Защита на уровне обработчиков** (`src/web-routes.ts` — новый экспорт `nonOwnerPeerRejection`, `src/index.ts`): все мутирующие маршруты (`/halt`, `/plan`, `/pause`, `/resume`, `/member-model`, `/message`, `/reassign`, `/archive`, `/compact`) повторно проверяют пир внутри обработчика — и в общем пути `readPostControlTarget`, и инлайн в `/halt` и `/plan`. Будущий маршрут, зарегистрированный в обход обёртки, не сможет действовать по клиентскому `sessionId` без авторизации.
3. **Ограничение (задокументированный остаточный риск):** в DSH 0.4 `PrincipalMap` содержит единственный principal — локального владельца (`{ kind: 'owner' }`), и на пире нет привязки к конкретной сессии. Поэтому «сверка peer ↔ team.captainSessionId» из рекомендации аудита на текущем хосте вырождается в owner-проверку (реализована выше). Попытка добавить собственную схему привязки «team → principal» не вводится: команды создаются через инструменты капитана, где пир недоступен, — поле нечем было бы заполнять, а фиктивный контракт хуже честно задокументированного ограничения. Для многопользовательского хоста достаточно расширения `PrincipalMap` — реализованная fail-closed проверка уже отклонит любой не-owner principal.

### SEC-2 (Medium→Low) — раскрытие данных всех команд через GET /state

`src/snapshot.ts` — новый экспорт `redactCrossWorkspaceSnapshots`; `src/index.ts` (маршрут `/state`): запрос **без** параметра `?session=` агрегирует все workspace'ы, поэтому отдаёт метаданные дашборда, но вырезает поля, нужные только командно-зависимому виду: `executionPrompt`, `description` (команды и задач), `lastError`/`spawnError`, содержимое `captainInbox` и ленты сообщений (оставлены отправитель/время). Запрос с явным `?session=` сохраняет полную детализацию — панель при этом сфокусирована на одной команде. Поведение уже используемых клиентом запросов `?summary=1` не меняется; панель при отсутствии scope получает summary-подобные данные (это её режим обзора многих команд).

### SEC-3 (Low) — обход stateDir из конфигурации

`src/index.ts` — новый `resolveStateDir()`, вызывается один раз в `apply()` (все потребители используют именно это резолв-значение): принимает только нормализованный относительный путь без `..`, без backslash, без абсолютных путей и дисковых букв; иначе — **отказ монтирования** (throw с внятным сообщением). Значение вида `.agent-teams/../../.ssh` больше никогда не дойдёт до `createTeamDir`/`removeTeamDir`.

### SEC-4/SEC-5 (Low) — межпроцессные гонки

Контракт формализован в `src/state.ts` (doc-комментарий `withTeamLock`): блокировка — process-local, состояние команд должно мутировать ровно **process per workspace**; для кросс-процессных инструментов требуется workspace-level lease или статус offline-only; `runtimeControl.ownerId` (per-process UUID) не различает перезапущенного владельца и второй живой процесс. Файловый lease намеренно не вводится в этом проходе: атомарный rename уже исключает частичные записи, а корректный межпроцессный lease требует отдельного дизайна (столование протухших lease, Windows-совместимость) — риск регрессии выше пользы для Low-находки. Зафиксировано как ограничение в отчёте аудита и здесь.

## Не исправлено (осознанно)

- SEC-6…SEC-14 — Info/проверенные меры, правок не требуют.
- `pnpm audit` — средовое ограничение (corepack signature error), вне рамок кода; отмечено аудитором, требуется запуск в исправной среде перед публикацией MR.

## Верификация

- `node --test scripts/security-fixes.test.mjs` — 6/6 (SEC-1 fail-closed peer (включая регресс «пир без principal»), handler-layer проверка, aborted peer → 401, SEC-2 маскирование + неизменность исходных снимков, SEC-3 полный набор отказов + отказ монтирования).
- `pnpm verify:web-routes` — PASS (реальный хост 0.4: 401/403/413/origin/fail-closed/reload).
- `scripts/runtime-control.test.mjs` — 17/17 (попутно исправлена форма вызова `route.handler(req, res, { peer: … })` на корректную `{ principal: … }` в двух стабах — старая форма маскировалась тем, что обработчики игнорировали третий аргумент).
- `team-console` 13/13, `workspace-activity` 16/16, `http-body` 2/2.
- `pnpm typecheck` exit 0; `pnpm build` exit 0; `node scripts/git-artifacts.mjs` — артефакты соответствуют исходникам.
- Полный `pnpm verify` — см. финальный прогон в описании коммита.

## Изменённые файлы

- `src/web-routes.ts` — fail-closed principal + `nonOwnerPeerRejection`.
- `src/index.ts` — `resolveStateDir` (SEC-3), маскирование `/state` (SEC-2), peer-проверки в мутирующих маршрутах (SEC-1).
- `src/snapshot.ts` — `redactCrossWorkspaceSnapshots` (SEC-2).
- `src/state.ts` — контракт SEC-4/SEC-5 в doc-комментарии.
- `scripts/security-fixes.test.mjs` — новые регресс-тесты; `package.json` — `verify:security-fixes` в цепочке.
- `scripts/runtime-control.test.mjs` — корректная форма peer в стабах.
