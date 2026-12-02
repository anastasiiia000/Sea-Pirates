# «Морской бой» — серверный слой v1.2

## Статус

Подготовлена реализация серверного слоя для локальной проверки и последующего подключения к проекту Supabase:

- одна Edge Function `game-api` маршрутизирует API-действия;
- SQL RPC-функции в `public` выполняют атомарные операции над закрытыми таблицами `private`;
- в RPC включена идемпотентность команд;
- приглашения генерируются детерминированно через HMAC, в БД сохраняется только SHA-256-хеш;
- роль пользователя определяется по проверенной Supabase Auth-сессии и серверному membership;
- вопрос и ключ ответа разделяются на стороне Edge Function;
- Broadcast отправляется только после успешной фиксации транзакции;
- клиентские каналы приватные и ограничиваются RLS-политикой `realtime.messages`.

Это кодовая заготовка для развёртывания, а не работающий удалённый сервис. В текущей среде нет проекта Supabase и PostgreSQL, поэтому SQL-функции ещё не выполнялись на настоящей базе. Перед реальным запуском обязательны `supabase db reset`/`supabase db push`, локальный прогон Edge Function и тесты с тремя ролями.

## Структура

```text
backend-v1/
  BACKEND_IMPLEMENTATION_NOTES.md
  .gitignore
  supabase/
    config.toml
    migrations/
      202612010001_schema_v1.sql
      202612010002_atomic_game_rpcs.sql
    functions/
      .env.example
      game-api/
        index.ts
  validation/
    deno-stubs.d.ts  # только для локальной статической проверки TypeScript
```

## Реализованные действия API

Все вызовы идут на `POST /functions/v1/game-api` с телом `{ "action": "...", "payload": { ... } }`.

| action | Назначение | Роль |
| --- | --- | --- |
| `create-game` | Создать комнату, команды и приглашения; создатель автоматически подключается как ведущий | Ведущий |
| `join-game` | Присоединиться по приглашению | Команда / ведущий |
| `get-game-state` | Получить role-filtered snapshot | Все роли |
| `touch-session` | Обновить heartbeat подключения (примерно раз в 20 секунд) | Все роли |
| `place-fleet` | Сохранить и проверить полный флот | Команда |
| `confirm-fleet` | Подтвердить готовность | Команда |
| `start-game` | Запустить партию и выбрать первую команду | Ведущий |
| `fire-shot` | Обработать координату и при попадании выдать вопрос | Команда, чей ход |
| `judge-answer` | Зафиксировать результат ответа | Ведущий |
| `pause-game` / `resume-game` | Поставить партию на паузу / продолжить | Ведущий |
| `undo-last-judgment` | Отменить последнее решение, если после него не было игрового действия | Ведущий |
| `finish-game` | Досрочно завершить партию без присвоения победы | Ведущий |

## Модель авторизации

1. Браузер создаёт анонимную Supabase Auth-сессию.
2. Edge Function проверяет переданный Bearer JWT через `auth.getUser(token)`.
3. Из проверенного Auth-ответа берётся `user.id`. `actorId`, `teamId` и роль из тела запроса не принимаются.
4. Edge Function вызывает RPC с серверным secret key.
5. RPC проверяет membership, роль, фазу игры, текущий ход и блокировки, затем выполняет транзакционное изменение.
6. Edge Function после успешного RPC отправляет приватные Broadcast-события с разным составом данных для общего, командного и teacher-канала.

`SUPABASE_SECRET_KEYS.default` используется только внутри Edge Function. Никогда не помещайте этот ключ в клиентские файлы, репозиторий или переписку.

## Heartbeat и статус подключения

Клиент каждой роли должен вызывать action `touch-session` примерно раз в 20 секунд. Сервер обновляет `private.game_memberships.last_seen_at`; в snapshot статус `connected` считается актуальным в течение 45 секунд. Heartbeat не меняет фазу партии и не передаёт ход. Если heartbeat не приходит, участник отображается как отключённый, но его игровая сессия сохраняется.

## Приглашения

`GAME_INVITE_HMAC_SECRET` — отдельный секрет приложения длиной не менее 32 байт. Приглашения вычисляются через HMAC от `actorId + idempotencyKey + roleSlot`, затем их SHA-256-хеши сохраняются в `private.game_invites`. Это позволяет безопасно восстановить тот же ответ при повторе `create-game` с тем же idempotency key, не сохраняя исходные токены в базе.

Приглашения действуют 7 дней и рассчитаны на одну сессию каждой команды и одну сессию ведущего. Ведущий, создавший комнату, автоматически присоединяется по учительскому приглашению в рамках того же HTTP-запроса.

## Настройка локального окружения

1. Установить Supabase CLI и Docker Desktop.
2. В корне проекта выполнить `supabase start`.
3. Скопировать `supabase/functions/.env.example` в `supabase/functions/.env` и задать локальный случайный `GAME_INVITE_HMAC_SECRET` (не использовать примерное значение).
4. Включить Anonymous Sign-Ins в Auth для локального проекта.
5. Выполнить `supabase db reset` — обе миграции создадут схему и загрузят 79 вопросов.
6. Запустить `supabase functions serve game-api --env-file supabase/functions/.env`.
7. В Dashboard Realtime отключить `Allow public access`.
8. Клиент должен подписываться на каналы с `config: { private: true }` и вызывать `await supabase.realtime.setAuth()` после появления Auth-сессии.

Для production:

1. Создать проект Supabase.
2. Включить Anonymous Sign-Ins.
3. Выполнить `supabase link --project-ref <project-ref>`.
4. Выполнить `supabase db push`.
5. Задать секреты `GAME_INVITE_HMAC_SECRET` и `APP_BASE_URL` через `supabase secrets set` или Dashboard → Edge Function Secrets.
6. Развернуть `supabase functions deploy game-api`.
7. Выключить публичные Realtime-каналы.
8. Проверить RLS и сценарии доступа до использования в классе.

Supabase Edge Runtime предоставляет `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEYS` и `SUPABASE_SECRET_KEYS`; код использует новые publishable/secret keys, а не legacy anon/service_role keys.

## Клиентская схема вызова

```js
// После создания клиента Supabase с publishable key:
const { data: authData, error: authError } = await supabase.auth.signInAnonymously();
if (authError) throw authError;

const idempotencyKey = crypto.randomUUID(); // сохранить до получения ответа API
const { data, error } = await supabase.functions.invoke('game-api', {
  body: {
    action: 'create-game',
    payload: {
      teamNames: { team1: 'Геометры', team2: 'Стереометры' },
      idempotencyKey,
    },
  },
});
if (error) throw error;
```

Для приватного Realtime-канала:

```js
await supabase.realtime.setAuth();
const channel = supabase
  .channel(`game:${gameId}`, { config: { private: true } })
  .on('broadcast', { event: 'answer_pending' }, ({ payload }) => {
    // Публичный безопасный статус: без координаты и текста вопроса.
  })
  .subscribe();
```

Командный браузер дополнительно подключается только к `game:<gameId>:team:<ownTeamId>`. Нельзя подписываться на канал соперника. Ведущий подписывается на `game:<gameId>:teacher`.

## Что проверено локально

- Мастер-банк, карточки участников и ключ ведущего синхронизированы: 79 карточек, номера 1–79.
- SQL seed migration проверен на точное совпадение формулировок и ответов с мастер-банком.
- При досрочном завершении партии открытый вопрос теперь закрывается в истории как `no_answer`, без начисления балла и повреждения корабля.

- Предыдущий независимый движок правил: 25/25 Node.js тестов проходят.
- `game-api/index.ts`: статическая проверка TypeScript проходит с локальными декларациями Supabase/Deno.
- JSON/SQL-данные банка: в миграцию включены 79 вопросов.

## Что не проверено и обязательно сделать до запуска

- Выполнение SQL в настоящем PostgreSQL/Supabase (в текущем контейнере `psql` и Supabase CLI не установлены).
- Поведение новых RPC при параллельных запросах на реальной БД.
- Авторизация private Realtime Broadcast в проекте.
- Интеграционные тесты двух команд и ведущего на трёх независимых браузерных сессиях.
- Восстановление соединения и сценарий истечения/повторной выдачи приглашения.
- Продуктовая проверка всех 79 ответов с учителем геометрии.

Не использовать комплект в реальном учебном занятии до прохождения этих проверок.
