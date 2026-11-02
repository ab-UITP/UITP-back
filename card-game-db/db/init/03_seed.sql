-- ============================================================================
--  Стартовый каталог карт (content_version = 1)
--  ON CONFLICT DO NOTHING — скрипт можно запускать повторно.
-- ============================================================================

INSERT INTO card_definitions
    (content_version, alias, card_type, element, base_strength, trainer_coeff, rarity, effect, image_path)
VALUES
    -- player: мораль > эрудиция > удача > мораль
    (1,'honest_friend',   'player','morality',  4, NULL,'R',  NULL, '/img/cards/honest_friend.png'),
    (1,'keeper_of_word',  'player','morality',  6, NULL,'SR', NULL, '/img/cards/keeper_of_word.png'),
    (1,'conscience',      'player','morality',  9, NULL,'SSR',NULL, '/img/cards/conscience.png'),
    (1,'honor_student',   'player','erudition', 4, NULL,'R',  NULL, '/img/cards/honor_student.png'),
    (1,'philosopher',     'player','erudition', 6, NULL,'SR', NULL, '/img/cards/philosopher.png'),
    (1,'prodigy',         'player','erudition', 9, NULL,'SSR',NULL, '/img/cards/prodigy.png'),
    (1,'gambler',         'player','luck',      4, NULL,'R',  NULL, '/img/cards/gambler.png'),
    (1,'dice_master',     'player','luck',      6, NULL,'SR', NULL, '/img/cards/dice_master.png'),
    (1,'fortune_favorite','player','luck',      9, NULL,'SSR',NULL, '/img/cards/fortune_favorite.png'),
    -- trainer: множитель силы 1.25..1.50
    (1,'school_coach',      'trainer', NULL, NULL, 1.25,'R',  NULL, '/img/cards/school_coach.png'),
    (1,'grand_strategist',  'trainer', NULL, NULL, 1.40,'SR', NULL, '/img/cards/grand_strategist.png'),
    -- buff / debuff: декларативные эффекты для движка 'core'
    (1,'pep_talk',    'buff',   NULL, NULL, NULL,'R',  '{"deltaStrength": 2}',           '/img/cards/pep_talk.png'),
    (1,'inspiration', 'buff',   NULL, NULL, NULL,'SR', '{"deltaStrength": 3}',           '/img/cards/inspiration.png'),
    (1,'doubt',       'debuff', NULL, NULL, NULL,'R',  '{"deltaOpponentStrength": -2}',  '/img/cards/doubt.png'),
    (1,'sabotage',    'debuff', NULL, NULL, NULL,'SR', '{"deltaOpponentStrength": -3}',  '/img/cards/sabotage.png')
ON CONFLICT (content_version, alias) DO NOTHING;
