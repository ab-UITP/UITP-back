-- ============================================================================
--  Схема БД «Тренеры» — пошаговая карточная игра (MVP)
--  Реализована строго по Mermaid erDiagram:
--    USERS, SESSIONS, CARD_DEFINITIONS, MATCHES, MATCH_PARTICIPANTS,
--    MATCH_CARDS, MATCH_MOVES, MATCH_EVENTS
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------- USERS -----
CREATE TABLE users (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    login         citext      NOT NULL UNIQUE,        -- регистронезависимый логин
    nickname      text        NOT NULL,
    password_hash text        NOT NULL,               -- строка формата PHC: $argon2id$...
    created_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT users_login_format CHECK (login ~ '^[A-Za-z0-9_.-]{3,50}$')
);

-- ------------------------------------------------------------- SESSIONS -----
CREATE TABLE sessions (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_id_idx    ON sessions (user_id);
CREATE INDEX sessions_expires_at_idx ON sessions (expires_at);  -- для фоновой чистки

-- ---------------------------------------------------- CARD_DEFINITIONS ------
-- Каталог карт (контент). Одна строка = один «рецепт» карты.
CREATE TABLE card_definitions (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    content_version integer      NOT NULL,             -- версия каталога (снапшот правил)
    alias           text         NOT NULL,             -- код карты, напр. 'philosopher'
    title           text         NOT NULL,             -- отображаемое название, напр. 'Философ'
    card_type       text         NOT NULL CHECK (card_type IN ('player','trainer','buff','debuff')),
    element         text         NULL  CHECK (element IN ('morality','erudition','luck')),
    base_strength   integer      NULL  CHECK (base_strength BETWEEN 1 AND 10000),       -- для player (макеты Полифеста: 550..2000)
    trainer_coeff   numeric(3,2) NULL  CHECK (trainer_coeff BETWEEN 1.25 AND 1.50),     -- для trainer
    rarity          text         NOT NULL CHECK (rarity IN ('R','SR','SSR')),
    effect          jsonb        NULL,                 -- декларативный перк (для 'core')
    perk            text         NULL,                 -- текст способности с макета карты
    image_path      text,
    CONSTRAINT card_definitions_version_alias_uq UNIQUE (content_version, alias),
    -- Какую карту к какому типу какие поля заполняют. У тренера и эффекта стихия
    -- допустима (у макетов Полифеста она есть): тренер усиливает игроков своей
    -- стихии, баф/дебафф получает стихийный бонус движка.
    CONSTRAINT card_type_shape_ck CHECK (
        (card_type = 'player'  AND element IS NOT NULL AND base_strength IS NOT NULL AND trainer_coeff IS NULL)
     OR (card_type = 'trainer' AND base_strength IS NULL AND trainer_coeff IS NOT NULL)
     OR (card_type IN ('buff','debuff') AND base_strength IS NULL AND trainer_coeff IS NULL)
    )
);
CREATE INDEX card_definitions_content_version_idx ON card_definitions (content_version);

-- -------------------------------------------------------------- MATCHES -----
CREATE TABLE matches (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    state           text     NOT NULL DEFAULT 'WAITING_GUEST'
                             CHECK (state IN ('WAITING_GUEST','TRAINER_PICK','PLACE',
                                              'BUFFS','RESOLVE','REFILL','FINISHED')),
    round           smallint NOT NULL DEFAULT 1 CHECK (round BETWEEN 1 AND 4),
    content_version integer  NOT NULL,   -- снапшот каталога, по которому играем
    host_user_id    uuid     NOT NULL REFERENCES users(id),
    invite_token    text,                -- SHA-256(raw-токена); raw выдаётся хосту один раз
    state_version   bigint   NOT NULL DEFAULT 0,   -- растёт при каждом изменении (polling)
    phase_deadline  timestamptz,
    winner_seat     smallint CHECK (winner_seat IN (0,1)),   -- seat 0 = host, 1 = guest
    created_at      timestamptz NOT NULL DEFAULT now(),
    finished_at     timestamptz,
    -- winner_seat/finished_at допустимы только в состоянии FINISHED:
    CONSTRAINT matches_finished_ck CHECK (
        (state = 'FINISHED') OR (winner_seat IS NULL AND finished_at IS NULL)
    )
);
CREATE UNIQUE INDEX matches_invite_token_uq ON matches (invite_token) WHERE invite_token IS NOT NULL;
CREATE INDEX matches_host_user_id_idx ON matches (host_user_id);
CREATE INDEX matches_state_idx        ON matches (state) WHERE state <> 'FINISHED';

-- ---------------------------------------------------------- MATCH_CARDS -----
-- Экземпляры карт внутри конкретного матча (колода/рука/стол/отбой).
CREATE TABLE match_cards (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    slot             bigint GENERATED ALWAYS AS IDENTITY NOT NULL,  -- стабильный числовой id карты в API и ходах
    match_id         uuid    NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    definition_id    uuid    NOT NULL REFERENCES card_definitions(id),
    card_instance_id uuid,   -- [N2H] связь с коллекцией игрока; в MVP всегда NULL
    owner_seat       smallint NOT NULL CHECK (owner_seat IN (0,1)),
    zone             text    NOT NULL CHECK (zone IN ('deck','hand','table','discard')),
    zone_order       integer NOT NULL CHECK (zone_order >= 0),
    CONSTRAINT match_cards_trainer_null_ck CHECK (card_instance_id IS NULL)  -- до появления коллекций
);
CREATE INDEX match_cards_lookup_idx     ON match_cards (match_id, owner_seat, zone, zone_order);
CREATE INDEX match_cards_definition_idx ON match_cards (definition_id);
CREATE INDEX match_cards_slot_idx       ON match_cards (match_id, slot);

-- --------------------------------------------------- MATCH_PARTICIPANTS -----
-- Ровно два участника (seat 0/1; максимум 2 обеспечивают CHECK seat + PK).
-- «Ровно 2 к началу игры» контролирует приложение (хост создаёт матч один).
CREATE TABLE match_participants (
    match_id        uuid     NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    seat            smallint NOT NULL CHECK (seat IN (0,1)),
    user_id         uuid     NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
    trainer_card_id uuid     REFERENCES match_cards(id) ON DELETE SET NULL,  -- до выбора — NULL
    score           integer  NOT NULL DEFAULT 0 CHECK (score >= 0),           -- выигранные раунды
    PRIMARY KEY (match_id, seat),
    CONSTRAINT match_participants_user_uq UNIQUE (match_id, user_id)  -- один игрок = одно место
);

-- ------------------------------------------------------------ MATCH_MOVES ---
-- Журнал ходов. Идемпотентность: UNIQUE (match_id, client_move_id).
CREATE TABLE match_moves (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    match_id       uuid     NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    round          smallint NOT NULL CHECK (round BETWEEN 1 AND 4),
    phase          text     NOT NULL,                       -- состояние матча на момент хода
    seat           smallint NOT NULL CHECK (seat IN (0,1)),
    move_type      text     NOT NULL CHECK (move_type IN ('pick_trainer','place_cards',
                                                            'play_buffs','refill')),
    payload        jsonb    NOT NULL DEFAULT '{}'::jsonb,
    client_move_id text     NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT match_moves_client_uq UNIQUE (match_id, client_move_id)
);
CREATE INDEX match_moves_match_idx ON match_moves (match_id, round, phase);

-- ----------------------------------------------------------- MATCH_EVENTS ---
-- Аудит-журнал событий партии (порядок задаёт bigint-идентификатор).
CREATE TABLE match_events (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    match_id   uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    type       text NOT NULL CHECK (type IN ('deal','reveal','resolve','timeout','finish')),
    payload    jsonb NOT NULL DEFAULT '{}'::jsonb,   -- для 'deal' сюда пишется seed раздачи
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX match_events_match_idx ON match_events (match_id, id);

COMMIT;
