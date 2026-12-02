# Card Game DB — только PostgreSQL в Docker

Минимальный вариант: **только база данных** по ER-схеме, без сервера и игровой логики. Полный стек (БД + API-сервис + клиент) поднимается из корневого `docker-compose.yml` этого репозитория.

## Запуск

```bash
docker compose up -d
```

Через несколько секунд БД готова:

```
Хост:      localhost:5432
База:      cardgame
Пользователь: cardgame
Пароль:    cardgame
```

При **первом** запуске (когда том `pgdata` пустой) автоматически применяются:

| Файл | Что делает |
|---|---|
| `db/init/01_extensions.sql` | расширения `pgcrypto` (uuid) и `citext` (регистронезависимые логины) |
| `db/init/02_schema.sql` | 8 таблиц по ER-диаграмме: users, sessions, card_definitions, matches, match_participants, match_cards, match_moves, match_events + индексы, CHECK-инварианты, триггеры `state_version`; дополнительно `card_definitions.title` (название карты для клиента) и `match_cards.slot` (стабильный id карты в API) |
| `db/init/03_seed.sql` | 15 демо-карт с названиями (content_version = 1) — можно удалить файл, если не нужен |

⚠️ Скрипты выполняются **только при первом создании тома**. Повторно применить схему к существующей БД можно так:

```bash
docker compose exec -T db psql -U cardgame -d cardgame < db/init/01_extensions.sql
docker compose exec -T db psql -U cardgame -d cardgame < db/init/02_schema.sql
docker compose exec -T db psql -U cardgame -d cardgame < db/init/03_seed.sql
```

## Как посмотреть на данные

**psql прямо в контейнере:**

```bash
docker compose exec db psql -U cardgame -d cardgame
\dt              -- список таблиц
\d matches       -- структура таблицы
\q               -- выход
```

**Adminer (веб-интерфейс):** откройте `http://localhost:8081`,
Система: `PostgreSQL`, Сервер: `db`, логин/пароль: `cardgame`.

**Любой клиент с хоста** (DBeaver, pgAdmin, DataGrip): `localhost:5432`.

## Полезные команды

```bash
docker compose ps              # статус и healthcheck
docker compose logs -f db      # логи postgres
docker compose stop            # остановить (данные остаются)
docker compose down            # остановить и убрать контейнеры (том остаётся)
docker compose down -v         # ПОЛНЫЙ сброс: контейнеры + данные
```

## Смена пароля

Поменяйте `POSTGRES_PASSWORD` в `docker-compose.yml` — но учтите: переменная действует
только при **первой** инициализации тома. Для уже созданной БД смените пароль через psql:

```sql
ALTER USER cardgame WITH PASSWORD 'новый_пароль';
```
