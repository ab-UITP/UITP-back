// Точка входа API-сервиса «Поликарты».
// Все данные живут в PostgreSQL (см. card-game-db); сервис лишь читает и пишет их.
import http from 'node:http'
import { config } from './config.js'
import { pool, pingDb } from './db.js'
import { sendJson, readBody } from './http.js'
import { startSession, endSession, userByRequest } from './sessions.js'
import { hashPassword, verifyPassword } from './passwords.js'
import { latestContentVersion, cardsByVersion } from './catalog.js'
import { ApiError, createMatch, joinMatch, leaveMatch, submitMove, surrenderMatch, waitForChange, wakeMatch, sweepTimeouts } from './matches.js'
import { matchState, catalogView } from './views.js'

// Логин обязан подчиняться CHECK users_login_format из схемы БД: ASCII, 3–50 символов.
// nickname (отображаемое имя) совпадает с логином — отдельного поля в форме нет.
const NAME_RE = /^[A-Za-z0-9_.-]{3,50}$/
const MIN_PASSWORD = 8
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// ============================== обработчики ==============================
async function handleAuth(req, res, action) {
  if (action === 'logout') {
    await endSession(req, res)
    sendJson(res, 200, { ok: true })
    return
  }
  const body = await readBody(req)
  if (typeof body.name !== 'string') throw new ApiError(400, 'BAD_NAME', 'Логин должен быть строкой')
  if (typeof body.password !== 'string') throw new ApiError(400, 'BAD_PASSWORD', 'Пароль должен быть строкой')
  const name = body.name.trim()
  const password = body.password

  if (action === 'register') {
    if (!NAME_RE.test(name)) throw new ApiError(400, 'BAD_NAME', 'Логин: 3–50 символов — латиница, цифры и знаки _ . -')
    if (password.length < MIN_PASSWORD) throw new ApiError(400, 'BAD_PASSWORD', 'Пароль: не короче 8 символов')
    const hash = hashPassword(password)
    try {
      const { rows } = await pool.query(
        'INSERT INTO users (login, nickname, password_hash) VALUES ($1, $2, $3) RETURNING id',
        [name, name, hash],
      )
      await startSession(req, res, rows[0].id)
      sendJson(res, 201, { name })
    } catch (error) {
      if (error.code === '23505') throw new ApiError(409, 'NAME_TAKEN', 'Это имя уже занято')
      throw error
    }
    return
  }

  if (action === 'login') {
    const { rows } = await pool.query('SELECT id, nickname, password_hash FROM users WHERE login = $1', [name])
    const user = rows[0]
    if (!user || !verifyPassword(password, user.password_hash)) {
      throw new ApiError(401, 'BAD_CREDENTIALS', 'Неверное имя или пароль')
    }
    await startSession(req, res, user.id)
    sendJson(res, 200, { name: user.nickname })
    return
  }

  throw new ApiError(404, 'NOT_FOUND')
}

async function handleCatalog(res) {
  const version = await latestContentVersion()
  const cards = await cardsByVersion(version)
  sendJson(res, 200, catalogView(cards, version))
}

async function handleMatchAction(req, res, user, matchId, action, url) {
  if (action === 'state') {
    if (req.method !== 'GET') throw new ApiError(405, 'METHOD_NOT_ALLOWED')
    const code = url.searchParams.get('code') ?? undefined
    const sinceRaw = url.searchParams.get('since')
    const since = sinceRaw === null ? undefined : Number(sinceRaw)
    let state = await matchState(user, matchId, code, publicOriginOf(req))
    // long-poll: ждём изменения версии, но не дольше LONG_POLL_MS
    if (since !== undefined && Number.isFinite(since) && since === state.stateVersion && state.status !== 'CLOSED') {
      await waitForChange(matchId)
      state = await matchState(user, matchId, code, publicOriginOf(req))
    }
    sendJson(res, 200, state)
    return
  }

  if (req.method !== 'POST') throw new ApiError(405, 'METHOD_NOT_ALLOWED')
  const origin = publicOriginOf(req)
  switch (action) {
    case 'join': {
      const body = await readBody(req)
      await joinMatch(user, matchId, body.code)
      wakeMatch(matchId)
      sendJson(res, 200, await matchState(user, matchId, body.code, origin))
      break
    }
    case 'leave': {
      await leaveMatch(user, matchId)
      wakeMatch(matchId)
      sendJson(res, 200, { ok: true })
      break
    }
    case 'surrender': {
      await surrenderMatch(user, matchId)
      wakeMatch(matchId)
      sendJson(res, 200, await matchState(user, matchId, undefined, origin))
      break
    }
    case 'moves': {
      const body = await readBody(req)
      const result = await submitMove(user, matchId, body)
      wakeMatch(matchId)
      sendJson(res, result.replayed ? 200 : 201, await matchState(user, matchId, undefined, origin))
      break
    }
    default:
      throw new ApiError(404, 'NOT_FOUND')
  }
}

function publicOriginOf(req) {
  const proto = req.headers['x-forwarded-proto'] || 'http'
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost'
  return `${proto}://${host}`
}

// ============================== маршрутизатор ==============================
async function route(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
  const parts = url.pathname.split('/').filter(Boolean)

  if (parts[0] !== 'api' || parts[1] !== 'v1') throw new ApiError(404, 'NOT_FOUND')
  const rest = parts.slice(2)

  // GET /api/v1/health — проверка сервиса и базы
  if (rest[0] === 'health' && req.method === 'GET') {
    try {
      await pingDb()
      sendJson(res, 200, { ok: true, service: 'uitp-api', db: 'up' })
    } catch {
      sendJson(res, 503, { ok: false, service: 'uitp-api', db: 'down' })
    }
    return
  }

  // GET /api/v1/catalog — публичный каталог карт из БД
  if (rest[0] === 'catalog' && req.method === 'GET') {
    await handleCatalog(res)
    return
  }

  // POST /api/v1/auth/{register,login,logout}
  if (rest[0] === 'auth' && rest[1]) {
    if (req.method !== 'POST') throw new ApiError(405, 'METHOD_NOT_ALLOWED')
    await handleAuth(req, res, rest[1])
    return
  }

  // дальше нужна сессия
  const user = await userByRequest(req)
  if (!user) throw new ApiError(401, 'UNAUTHORIZED')

  // GET /api/v1/me
  if (rest[0] === 'me' && req.method === 'GET') {
    sendJson(res, 200, { name: user.name })
    return
  }

  // POST /api/v1/matches — создать матч
  if (rest[0] === 'matches' && rest.length === 1) {
    if (req.method !== 'POST') throw new ApiError(405, 'METHOD_NOT_ALLOWED')
    const { matchId, code } = await createMatch(user)
    const origin = publicOriginOf(req)
    sendJson(res, 201, { ...(await matchState(user, matchId, code, origin)), inviteLink: `${origin}/m/${matchId}?code=${code}` })
    return
  }

  // /api/v1/matches/{id}/{action}
  if (rest[0] === 'matches' && rest[1] && rest[2]) {
    const matchId = rest[1]
    if (!UUID_RE.test(matchId)) throw new ApiError(404, 'MATCH_NOT_FOUND', 'Матч не найден')
    await handleMatchAction(req, res, user, matchId, rest[2], url)
    return
  }

  throw new ApiError(404, 'NOT_FOUND')
}

const server = http.createServer(async (req, res) => {
  try {
    await route(req, res)
  } catch (error) {
    if (res.headersSent) { res.destroy(); return }
    if (error instanceof ApiError) {
      sendJson(res, error.status, { error: error.code, message: error.message })
    } else {
      console.error(`${req.method} ${req.url}:`, error)
      const status = error.code === 'BAD_JSON' || error.code === 'BODY_TOO_LARGE' ? 400 : 500
      sendJson(res, status, { error: error.code || 'INTERNAL', message: error.code === 'BAD_JSON' ? 'Тело запроса должно быть JSON-объектом' : '' })
    }
  }
})

server.listen(config.port, '0.0.0.0', () => {
  console.log(`uitp-api: http://0.0.0.0:${config.port}`)
})

// Фоновая чистка: просроченные сессии и брошенные матчи-«приглашения».
const SWEEP_INTERVAL_MS = 60 * 60 * 1000
const sweeper = setInterval(async () => {
  try {
    await pool.query('DELETE FROM sessions WHERE expires_at < now()')
    // приглашения, которые никто не принял за сутки, закрываем как отменённые
    await pool.query(
      `UPDATE matches SET state = 'FINISHED', finished_at = now(), state_version = state_version + 1
        WHERE state = 'WAITING_GUEST' AND created_at < now() - interval '24 hours'`,
    )
  } catch (error) {
    console.error('sweeper:', error.message)
  }
}, SWEEP_INTERVAL_MS)
sweeper.unref()

// Таймер фаз: каждые 5 секунд проверяем истёкшие окна (phase_deadline) —
// офлайн-сопернику засчитываем поражение, онлайн-задумавшимся продлеваем окно.
const timeoutSweeper = setInterval(() => {
  sweepTimeouts().catch((error) => console.error('timeoutSweeper:', error.message))
}, 5000)
timeoutSweeper.unref()

async function shutdown() {
  clearInterval(sweeper)
  clearInterval(timeoutSweeper)
  server.close()
  await pool.end().catch(() => {})
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
