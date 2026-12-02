// Пул соединений с PostgreSQL и хелпер транзакций.
import pg from 'pg'
import { config } from './config.js'

export const pool = new pg.Pool({ ...config.db, max: 10, idleTimeoutMillis: 30_000 })

/** Обычный запрос. */
export function query(text, params) {
  return pool.query(text, params)
}

/** Транзакция: fn получает клиента с открытым BEGIN; исключение откатывает всё. */
export async function tx(fn) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    try { await client.query('ROLLBACK') } catch { /* соединение уже сломано */ }
    throw error
  } finally {
    client.release()
  }
}

export async function pingDb() {
  await query('SELECT 1')
}
