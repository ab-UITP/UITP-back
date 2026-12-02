// Сессии игроков в таблице sessions: cookie sid → строка сессии с истечением.
import { randomUUID } from 'node:crypto'
import { query } from './db.js'
import { config } from './config.js'
import { cookieSid, clearSessionCookie, sessionCookie } from './http.js'

export async function startSession(req, res, userId) {
  const sid = randomUUID()
  const expires = new Date(Date.now() + config.sessionTtlDays * 24 * 3600 * 1000)
  await query('INSERT INTO sessions (id, user_id, expires_at) VALUES ($1, $2, $3)', [sid, userId, expires])
  res.setHeader('Set-Cookie', sessionCookie(req, sid)['Set-Cookie'])
}

export async function endSession(req, res) {
  const sid = cookieSid(req)
  if (sidOk(sid)) await query('DELETE FROM sessions WHERE id = $1', [sid])
  res.setHeader('Set-Cookie', clearSessionCookie()['Set-Cookie'])
}

/** Кука sid попадает в запрос как uuid: в БД колонка sessions.id — uuid.
 * Браузер может прислать на том же адресе устаревшую или чужую куку (у прежнего
 * прототипа сид был hex-токеном из 64 символов) — тогда Postgres на КАЖДЫЙ запрос
 * отвечал бы 22P02 (invalid input syntax for type uuid). Поэтому сид без формы
 * UUID считаем «сессии нет»: пользователь просто гость и входит заново. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const sidOk = (sid) => typeof sid === 'string' && UUID_RE.test(sid)

/** Пользователь по cookie сессии; просроченная сессия удаляется. */
export async function userByRequest(req) {
  const sid = cookieSid(req)
  if (!sidOk(sid)) return null
  const { rows } = await query(
    `SELECT u.id, u.login, u.nickname, s.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.id = $1`,
    [sid],
  )
  if (!rows.length) return null
  if (rows[0].expires_at <= new Date()) {
    await query('DELETE FROM sessions WHERE id = $1', [sid])
    return null
  }
  return { id: rows[0].id, login: String(rows[0].login), name: rows[0].nickname }
}
