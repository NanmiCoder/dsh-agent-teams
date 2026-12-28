# Сводка по MR (t6, финальная верификация)

- Дата: 2026-12-29
- Базовый upstream-репозиторий: `NanmiCoder/dsh-agent-teams`, ветка `main` (770f87b)
- Рабочее дерево: `/Users/akudryavtsev/IdeaProjects/AV/temp/dsh-agent-teams`

## Итоговое дерево

Три независимые ветки MR; `fix/security-audit` построена поверх `feat/dsh-0.4-compat`
(следует мержить/ребейзить в порядке: compat → security), `feat/ru-locale` независима от обеих.

| Ветка | Коммит(ы) | Объём | Назначение |
|---|---|---|---|
| `feat/dsh-0.4-compat` | 5eb1a50 | 20 файлов, +8475/−6514 | MR 1: адаптация к DSH 0.4.0-rc.1 |
| `feat/ru-locale` | 654c83a + eb17ef4 | 3 файла, +393/−3 | MR 2: русская локаль в исходниках |
| `fix/security-audit` | 863dcee | 17 файлов, +471/−48 (поверх compat) | MR 3: закрытие находок security-аудита |

## MR 1 — `feat/dsh-0.4-compat`: адаптация к DSH 0.4.0-rc.1

- Манифесты: точная когорта `@deepseek-ai/*` 0.4.0-rc.1 (без caret), cordis 4.3.0,
  schemastery 3.21.0 pinned; точные pnpm-override'ы для всех dsh-* devDep, включая
  новые `dsh-tool-registry-native`/`dsh-tool-registry-ptc`; `engines.node`
  `^24.22.3 || >=26.13.1` (этаж 0.4: node:zlib zstd, `import.meta.main`).
- `compatibility.json`: track-preview 0.4.0-rc.1; `recommendedHost` остался 0.2.2-rc.5.
- Исходники: `workspaceDirectoryOf()` (dual-generation: 0.4 `registry.environments.mainDirectory`
  / 0.2 `ws.path`), `agent/request-error` → `agent/request-finish`
  (`reason: { kind, failure }`), одноаргументный `installModelSelection`.
- Тестовая инфраструктура портирована: web-routes-verify переписан под модель
  аутентификации 0.4 (PeerScope, 401/403/413, origin-trust, fail-closed dispose);
  harness-compat-tdd — под durable `agent.model` API, `agent/pre-step`,
  `request-finish` и tree delivery manager; verify-runtime-e2e — через `runCli()`
  bootstrap + дедупликация бандл-плагина `compaction-basic`; новый общий хелпер
  `scripts/test-native-root.mjs`.
- Отчёт: `docs/notes/compat-report.md`.

## MR 2 — `feat/ru-locale`: русификация

- `src/client/locales.ts`: словарь `ru` — 355 ключей, полный паритет с `en` и `zh`
  (проверено программно: 355/355/355, 0 missing / 0 extra).
- `src/client/index.tsx`: регистрация словаря. **Исправлено при финальной верификации
  (eb17ef4):** типизированная bilingual-форма `register(ns, { zh, en })` принимает
  только builtin-локали хоста, поэтому `ru` зарегистрирован через single-locale
  language-pack overload + `locale.addLanguage({ id: 'ru', label: 'Русский', fallback: 'en' })`
  с обратным порядком disposable. До фикса ветка не проходила собственный typecheck.
- `locale/ru.json`: русская metadata плагина (title/description).
- Верификация ветки: `pnpm typecheck` exit 0, `pnpm build` exit 0 на её собственной
  когорте 0.2.1-rc.2 (отдельный worktree).

## MR 3 — `fix/security-audit`: закрытие находок аудита (поверх MR 1)

- SEC-1 (Medium): fail-closed owner-principal в `authenticatedWebRoutes` (пир без
  principal ранее проходил — конкретный дефект) + `nonOwnerPeerRejection()` —
  повторная проверка пира внутри всех 9 мутирующих маршрутов.
- SEC-2 (Medium→Low): unscoped `GET /state` отдаёт метаданные без editor-текста
  (`executionPrompt`, `description`), ошибок членов и содержимого сообщений;
  `?session=` сохраняет полную детализацию.
- SEC-3 (Low): `resolveStateDir()` — валидация `stateDir` на маунте, traversal
  (в т.ч. `.agent-teams/../../.ssh`) валит загрузку плагина.
- SEC-4/SEC-5 (Low): ограничение «один мутирующий процесс на workspace» и
  семантика `runtimeControl.ownerId` зафиксированы как явный контракт в `state.ts`;
  файловый lease сознательно отложен (обоснование в отчёте).
- Регресс-тесты: `scripts/security-fixes.test.mjs` (6 тестов) в цепочке verify
  (`verify:security-fixes`); попутно исправлена форма peer-стабов в
  `runtime-control.test.mjs`.
- Отчёты: `docs/notes/security-audit.md`, `docs/notes/security-fixes-report.md`.

## Финальная верификация итогового дерева (fix/security-audit, Node 23.6.0 локально)

- `pnpm typecheck` — exit 0.
- `pnpm build` — exit 0; `node scripts/git-artifacts.mjs` — артефакты соответствуют.
- Полный `pnpm verify` — **exit 0, 0 ELIFECYCLE, 486 PASS-строк**; все 40+ gate-наборов
  зелёные (compatibility 17/17, release 7/7, member-failure 24/24 ×3 режима,
  runtime-control 17/17, harness-compat 25/25, capabilities 17 pass/1 skip,
  web-routes PASS на реальном хосте 0.4, security-fixes 6/6, и т.д.).
- Два документированных SKIP (см. ограничения ниже).

## Известные ограничения / CI-матрица upstream

1. **Локальный Node 23.6.0 ниже этажа DSH 0.4** (`engines.node >= 24.22.3`):
   - `verify:runtime-e2e` пропускается с маркером `SKIP runtime-control E2E …`
     (`DSH_FORCE_RUNTIME_E2E=1` форсирует). Загрузка реального хоста 0.4 проверена
     вручную (плагины корректно пендят на `workspaceRegistry`/`sessionPersistence`);
     полный прогон требует CI с Node 24+.
   - `verify:legacy-session-repair` пропускается (`node:zlib` zstd отсутствует).
2. **PTC-binding подтесты** capabilities (2 шт.) скрыты за `DSH_COMPAT_PTC_FULL=1`:
   привязка PTC требует persisted sessionData-стека, который голый тестовый Context
   не монтирует. Покрытие: 17/18 зелёные, 1 skip.
3. **`pnpm audit` не выполнялся** — corepack в среде падает на проверке подписи
   манифеста npm (окружение, не репозиторий). Перед публикацией MR прогнать
   `pnpm audit` в исправной среде (рекомендация аудита).
4. **Порядок интеграции MR**: security-MR содержит compat-коммит в истории;
   upstream-мержить compat, затем security (rebase — тривиален), локаль независима.
5. На CI upstream ожидается Node 24.x: оба SKIP автоматически снимутся, полный
   набор должен пройти без изменений; единственный ожидаемый WARN — engines-предупреждение
   pnpm исчезает на Node ≥ 24.22.3.
