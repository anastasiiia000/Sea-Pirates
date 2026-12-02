# «Морской бой» — backend scaffold v1.1

Это подготовленный серверный каркас первой сетевой версии. Он ещё не подключён к реальному проекту Supabase и не прошёл интеграционные испытания на PostgreSQL/Realtime.

## Содержимое

- `supabase/migrations/202612010001_schema_v1.sql` — базовая схема.
- `supabase/migrations/202612010002_atomic_game_rpcs.sql` — транзакционные RPC-функции и начальный seed согласованного банка из 79 вопросов.
- `supabase/functions/game-api/index.ts` — единый Edge Function API.
- `supabase/config.toml` — конфигурация Supabase CLI.
- `supabase/functions/.env.example` — пример локальных переменных; секреты не добавлять в Git.
- `content/` — мастер-банк, карточки участников, ключ ведущего и редакторская ведомость.
- `game-engine/` — независимое ядро игровых правил и его Node.js-тесты.
- `BACKEND_IMPLEMENTATION_NOTES.md` — настройка, роли, каналы, действия API.
- `server_api_contract_v1.md` — HTTP-контракты.
- `database_architecture_v1.md` — архитектура базы данных.
- `validation/` — локальные проверки целостности и статическая проверка TypeScript.

## Локальные проверки

Нужен Node.js 20+ и TypeScript 5+.

```bash
node --test game-engine/game-engine.test.mjs
node validation/verify_bundle.mjs
node validation/verify_client_contract.mjs

tsc --noEmit --target ES2022 --module ESNext --moduleResolution bundler \
  --lib ES2022,DOM --skipLibCheck --strict \
  validation/deno-stubs.d.ts supabase/functions/game-api/index.ts
```

## Важное о безопасности

- Master bank и answer key помещаются только на серверную сторону.
- Команда получает только собственный флот, публичное состояние и собственный текст вопроса.
- Расположение обоих флотов читается только транзакционными `SECURITY DEFINER` RPC внутри серверной стороны.
- Клиент вызывает Edge Function с проверенным Supabase Auth JWT.
- Secret key Supabase и `GAME_INVITE_HMAC_SECRET` не должны попадать в браузер, Git или переписку.
- Не добавлять `private` в Exposed schemas Supabase Data API.

## Ограничения проверки

В текущей среде не установлены Supabase CLI, Deno и PostgreSQL. Поэтому выполнены только Node.js domain tests, проверка согласованности банка JSON↔SQL и статическая проверка TypeScript с локальными декларациями. SQL-миграции, Edge Function, RLS и Realtime нужно выполнить и проверить в отдельном Supabase-проекте до использования на занятии.
