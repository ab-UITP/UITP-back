// Каталог карт: единственный источник контента — таблица card_definitions в PostgreSQL.
import { query } from './db.js'

/** Актуальная версия каталога (снапшот правил). */
export async function latestContentVersion() {
  const { rows } = await query('SELECT max(content_version) AS version FROM card_definitions')
  return rows[0].version ?? 0
}

/** Все карты версии. element/effect/image_path могут быть NULL по схеме. */
export async function cardsByVersion(version) {
  const { rows } = await query(
    `SELECT id, alias, title, card_type, element, base_strength, trainer_coeff, rarity, effect, perk, image_path
       FROM card_definitions
      WHERE content_version = $1
      ORDER BY alias`,
    [version],
  )
  return rows
}

/** Значение эффекта бафа/дебафа по модулю (в JSONB лежит со знаком). */
export function effectValue(definition) {
  const effect = definition.effect ?? {}
  const delta = effect.deltaStrength ?? effect.deltaOpponentStrength ?? 0
  return Math.abs(Number(delta))
}
