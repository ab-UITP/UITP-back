// Матчи: создание, присоединение по коду-приглашению, ходы и состояние.
// Вся игровая сторона хранится в PostgreSQL: matches, match_participants, match_cards,
// match_moves (журнал ходов с идемпотентностью) и match_events (аудит раздач/расчётов).
import { createHash, randomInt } from 'node:crypto'
import { tx, query } from './db.js'
import { latestContentVersion, cardsByVersion, effectValue } from './catalog.js'
import { calcStrength, matchOutcome, mulberry32, shuffleWith } from './engine.js'
import { config } from './config.js'

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789' // без 0/O и 1/I/L
const TABLE_START = 3      // стартовые игроки на столе
const HAND_EFFECTS = 2     // стартовые бафы/дебафы в руке
const REFILL_PLAYERS = 2   // добор игроков в конце раунда
const REFILL_EFFECT_ROUND_MAX = 3 // эффекты добираются перед раундами 2 и 3

export class ApiError extends Error {
  constructor(status, code, message = '') {
    super(message)
    this.status = status
    this.code = code
  }
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function makeCode() {
  let code = ''
  for (let i = 0; i < 6; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]
  return code
}

// ============================== long-poll ожидания ==============================
/** matchId → набор колбэков ожидающих long-poll запросов. */
const waiters = new Map()

export function wakeMatch(matchId) {
  const set = waiters.get(matchId)
  if (!set) return
  waiters.delete(matchId)
  for (const wake of set) wake()
}

export function waitForChange(matchId, timeoutMs = config.longPollMs) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      const set = waiters.get(matchId)
      if (set) { set.delete(done); if (!set.size) waiters.delete(matchId) }
      resolve()
    }
    const timer = setTimeout(done, timeoutMs)
    if (!waiters.has(matchId)) waiters.set(matchId, new Set())
    waiters.get(matchId).add(done)
  })
}

// ============================== presence и таймауты фаз ==============================
// Участник «на связи», пока его клиент опрашивает состояние (long-poll цикл ≤ 25 c,
// окно с запасом). Хранится в памяти процесса: сервис масштабируется в один инстанс.
const presence = new Map() // `${matchId}:${seat}` → время последнего опроса

export function touchPresence(matchId, seat) {
  presence.set(`${matchId}:${seat}`, Date.now())
}

export function isPresent(matchId, seat) {
  const ts = presence.get(`${matchId}:${seat}`)
  return ts !== undefined && Date.now() - ts < config.presenceWindowMs
}

/** (Пере)запуск окна на завершение текущей фазы. */
function armDeadline(client, matchId, seconds = config.phaseDeadlineSec) {
  return client.query(
    'UPDATE matches SET phase_deadline = now() + make_interval(secs => $2) WHERE id = $1',
    [matchId, seconds],
  )
}

// ============================== создание и подключение ==============================
export function createMatch(user) {
  return tx(async (client) => {
    const contentVersion = await latestContentVersion()
    if (!contentVersion) throw new ApiError(503, 'NO_CATALOG', 'Каталог карт в базе пуст')
    for (let attempt = 0; attempt < 10; attempt++) {
      const raw = makeCode()
      try {
        const { rows } = await client.query(
          `INSERT INTO matches (state, round, content_version, host_user_id, invite_token)
           VALUES ('WAITING_GUEST', 1, $1, $2, $3)
           RETURNING id`,
          [contentVersion, user.id, sha256(raw)],
        )
        const matchId = rows[0].id
        await client.query(
          'INSERT INTO match_participants (match_id, seat, user_id) VALUES ($1, 0, $2)',
          [matchId, user.id],
        )
        return { matchId, code: raw }
      } catch (error) {
        if (error.code !== '23505') throw error // unique_violation: код приглашения занят — пробуем снова
      }
    }
    throw new ApiError(500, 'CODE_GENERATION_FAILED', 'Не удалось сгенерировать код приглашения')
  })
}

async function lockMatch(client, matchId) {
  const { rows } = await client.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId])
  return rows[0] ?? null
}

async function seatOf(client, matchId, userId) {
  const { rows } = await client.query(
    'SELECT seat FROM match_participants WHERE match_id = $1 AND user_id = $2',
    [matchId, userId],
  )
  return rows.length ? rows[0].seat : null
}

function badRequest(message) {
  return new ApiError(400, 'BAD_REQUEST', message)
}

/** Гость входит по коду приглашения; здесь же происходит раздача. */
export function joinMatch(user, matchId, code) {
  return tx(async (client) => {
    const match = await lockMatch(client, matchId)
    if (!match) throw new ApiError(404, 'MATCH_NOT_FOUND', 'Матч не найден')
    const seat = await seatOf(client, matchId, user.id)
    if (seat !== null) return { matchId, rejoined: true } // уже в матче
    if (match.state !== 'WAITING_GUEST') {
      throw new ApiError(409, 'MATCH_FULL', 'Ссылка больше не работает: матч отменён или в нём уже два игрока')
    }
    if (match.invite_token !== sha256(String(code ?? ''))) {
      throw new ApiError(404, 'MATCH_NOT_FOUND', 'Матч не найден')
    }
    await client.query(
      'INSERT INTO match_participants (match_id, seat, user_id) VALUES ($1, 1, $2)',
      [matchId, user.id],
    )
    await dealHands(client, match)
    await client.query(
      "UPDATE matches SET state = 'TRAINER_PICK', state_version = state_version + 1 WHERE id = $1",
      [matchId],
    )
    await armDeadline(client, matchId) // окно на выбор тренеров
    return { matchId, joined: true }
  })
}

/** Раздача обоим местам: 3 игрока на стол, колода игроков, эффекты в руку/колоду, оба тренера. */
async function dealHands(client, match) {
  const cards = await cardsByVersion(match.content_version)
  const players = cards.filter((card) => card.card_type === 'player')
  const trainers = cards.filter((card) => card.card_type === 'trainer')
  const effects = cards.filter((card) => card.card_type === 'buff' || card.card_type === 'debuff')
  const seed = randomInt(2 ** 31)
  const rows = []
  for (const seat of [0, 1]) {
    const deckPlayers = shuffleWith(players, mulberry32(seed + seat))
    deckPlayers.forEach((card, index) => {
      // первые 3 — на стол, остальные в колоду; порядок в колоде = порядок раздачи
      rows.push(seat, index < TABLE_START ? 'table' : 'deck', index, card.id)
    })
    const deckEffects = shuffleWith(effects, mulberry32(seed * 2 + seat))
    deckEffects.forEach((card, index) => {
      rows.push(seat, index < HAND_EFFECTS ? 'hand' : 'deck', index, card.id)
    })
    trainers.forEach((card, index) => rows.push(seat, 'hand', index, card.id))
  }
  const values = []
  const params = []
  for (let i = 0; i < rows.length / 4; i++) {
    const [seat, zone, zoneOrder, definitionId] = rows.slice(i * 4, i * 4 + 4)
    values.push(`($${params.length + 1}, $${params.length + 2}, $${params.length + 3}, $${params.length + 4}, $${params.length + 5})`)
    params.push(match.id, seat, zone, zoneOrder, definitionId)
  }
  await client.query(
    `INSERT INTO match_cards (match_id, owner_seat, zone, zone_order, definition_id) VALUES ${values.join(',')}`,
    params,
  )
  await addEvent(client, match.id, 'deal', { kind: 'initial', seed, round: 1 })
}

async function addEvent(client, matchId, type, payload) {
  await client.query('INSERT INTO match_events (match_id, type, payload) VALUES ($1, $2, $3)', [matchId, type, payload])
}

// ============================== ходы ==============================
/** Валидный ход игрока. Возвращает признак повторной отправки того же clientMoveId. */
export function submitMove(user, matchId, move) {
  return tx(async (client) => {
    const match = await lockMatch(client, matchId)
    if (!match) throw new ApiError(404, 'MATCH_NOT_FOUND', 'Матч не найден')
    const seat = await seatOf(client, matchId, user.id)
    if (seat === null) throw new ApiError(403, 'NOT_PARTICIPANT', 'Вы не участник этого матча')
    if (match.state === 'FINISHED') throw new ApiError(409, 'MATCH_FINISHED', 'Матч уже завершён')

    const type = String(move.type ?? '')
    const clientMoveId = String(move.clientMoveId ?? '')
    if (!clientMoveId) throw badRequest('Нужен clientMoveId для идемпотентности')
    if (!['pick_trainer', 'play_buffs', 'refill'].includes(type)) throw badRequest('Неизвестный тип хода')

    const existing = await client.query(
      'SELECT id FROM match_moves WHERE match_id = $1 AND client_move_id = $2',
      [matchId, clientMoveId],
    )
    if (existing.rows.length) return { matchId, replayed: true }

    const payload = move.payload
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw badRequest('Данные хода должны быть объектом')
    }
    if (type === 'pick_trainer') await handlePickTrainer(client, match, seat, payload, clientMoveId)
    else if (type === 'play_buffs') await handlePlayBuffs(client, match, seat, payload, clientMoveId)
    else await handleRefill(client, match, seat, payload, clientMoveId)

    await client.query('UPDATE matches SET state_version = state_version + 1 WHERE id = $1', [matchId])
    return { matchId, applied: type }
  })
}

async function moveAlreadyDone(client, matchId, round, seat, moveType) {
  const { rows } = await client.query(
    'SELECT id FROM match_moves WHERE match_id = $1 AND round = $2 AND seat = $3 AND move_type = $4',
    [matchId, round, seat, moveType],
  )
  return rows.length > 0
}

async function addMove(client, match, seat, moveType, phase, payload, clientMoveId) {
  await client.query(
    `INSERT INTO match_moves (match_id, round, phase, seat, move_type, payload, client_move_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [match.id, match.round, phase, seat, moveType, JSON.stringify(payload), clientMoveId],
  )
}

/** Ход «выбор тренера». Когда выбрали оба — матч переходит в фазу бафов. */
async function handlePickTrainer(client, match, seat, payload, clientMoveId) {
  if (match.state !== 'TRAINER_PICK') {
    throw new ApiError(409, 'WRONG_PHASE', 'Тренер уже выбран или фаза не та')
  }
  if (await moveAlreadyDone(client, match.id, match.round, seat, 'pick_trainer')) {
    throw new ApiError(409, 'MOVE_ALREADY_DONE', 'Тренер уже выбран')
  }
  const trainerSlot = Number(payload.trainerCardId)
  const card = await cardBySlot(client, match.id, trainerSlot)
  if (!card || card.owner_seat !== seat || card.card_type !== 'trainer') {
    throw badRequest('Такого тренера нет в вашей руке')
  }
  await client.query(
    'UPDATE match_participants SET trainer_card_id = $1 WHERE match_id = $2 AND seat = $3',
    [card.id, match.id, seat],
  )
  await addMove(client, match, seat, 'pick_trainer', 'TRAINER_PICK', { trainerCardId: trainerSlot }, clientMoveId)
  const { rows } = await client.query(
    'SELECT count(*)::int AS picked FROM match_participants WHERE match_id = $1 AND trainer_card_id IS NOT NULL',
    [match.id],
  )
  if (rows[0].picked === 2) {
    await client.query("UPDATE matches SET state = 'BUFFS' WHERE id = $1", [match.id])
    await armDeadline(client, match.id) // окно на фазу бафов
  } else {
    await armDeadline(client, match.id) // перезапуск окна: ждём выбор второго тренера
  }
}

/** Ход «разыграть бафы/дебафы». Когда готовы оба — расчёт раунда. */
async function handlePlayBuffs(client, match, seat, payload, clientMoveId) {
  if (match.state !== 'BUFFS') {
    throw new ApiError(409, 'WRONG_PHASE', 'Сейчас нельзя разыгрывать карты')
  }
  if (await moveAlreadyDone(client, match.id, match.round, seat, 'play_buffs')) {
    throw new ApiError(409, 'MOVE_ALREADY_DONE', 'Вы уже подтвердили готовность в этом раунде')
  }
  if (!Array.isArray(payload.effects)) throw badRequest('Эффекты должны быть массивом')
  const effects = payload.effects
  if (effects.length > 6) throw badRequest('Слишком много карт в одном ходе')

  const myTable = await zoneCards(client, match.id, seat, 'table')
  const opponentSeat = 1 - seat
  const oppTable = await zoneCards(client, match.id, opponentSeat, 'table')
  const myHand = await zoneCards(client, match.id, seat, 'hand')

  const played = []
  const seenCards = new Set()
  for (const item of effects) {
    const cardSlot = Number(item?.cardId)
    const targetSlot = Number(item?.targetId)
    const card = myHand.find((row) => row.slot === cardSlot)
    if (!card || card.card_type === 'player' || card.card_type === 'trainer') {
      throw badRequest('Карты эффекта нет у вас в руке')
    }
    if (seenCards.has(cardSlot)) throw badRequest('Одну карту нельзя разыграть дважды')
    seenCards.add(cardSlot)
    const allowedTargets = card.card_type === 'buff' ? myTable : oppTable
    if (!allowedTargets.some((row) => row.slot === targetSlot)) {
      throw badRequest(card.card_type === 'buff' ? 'Баф кладётся на свою карту на столе' : 'Дебаф кладётся на карту соперника')
    }
    played.push({ cardId: cardSlot, targetId: targetSlot })
  }

  await moveEffectsToDiscard(client, match.id, seat, [...seenCards])
  await addMove(client, match, seat, 'play_buffs', 'BUFFS', { effects: played }, clientMoveId)

  const opponentMove = await moveExists(client, match.id, match.round, opponentSeat, 'play_buffs')
  if (opponentMove) await resolveRound(client, match)
  else await armDeadline(client, match.id) // перезапуск окна: ждём соперника
}

/** Расчёт раунда, события, счёт и переход к добору (или финал матча). */
async function resolveRound(client, match) {
  const round = match.round
  const seats = []
  for (const seat of [0, 1]) {
    const trainer = await trainerOf(client, match.id, seat)
    const table = await zoneCards(client, match.id, seat, 'table')
    const move = await movePayload(client, match.id, round, seat, 'play_buffs')
    const played = await playedViews(client, match.id, move?.payload?.effects ?? [])
    seats[seat] = { seat, trainer, table, played, calc: null }
  }
  const calcOf = (seat) => {
    const mine = seats[seat]
    const theirs = seats[1 - seat]
    // playedViews отдаёт view-карты { kind, el, val } — приводим к формату движка { effectValue, element }
    const toEngine = (p) => ({ card: { effectValue: p.card.val, element: p.card.el }, targetSlot: p.targetSlot })
    const buffs = mine.played.filter((p) => p.card.kind === 'buff').map(toEngine)
    const debuffs = theirs.played.filter((p) => p.card.kind === 'debuff').map(toEngine)
    return calcStrength(mine.table, mine.trainer, buffs, theirs.table, theirs.trainer, debuffs)
  }
  seats[0].calc = calcOf(0)
  seats[1].calc = calcOf(1)
  const totals = [seats[0].calc.total, seats[1].calc.total]
  const winnerSeat = totals[0] > totals[1] ? 0 : totals[1] > totals[0] ? 1 : null
  if (winnerSeat !== null) {
    await client.query(
      'UPDATE match_participants SET score = score + 1 WHERE match_id = $1 AND seat = $2',
      [match.id, winnerSeat],
    )
  }
  await addEvent(client, match.id, 'resolve', {
    round,
    seats: seats.map(({ seat, trainer, table, played, calc }) => ({
      seat,
      calc,
      trainer: trainer && cardView(trainer),
      table: table.map(cardView),
      // тот же формат, что и в состоянии матча: { card, target }
      played: played.map((p) => ({ card: p.card, target: p.targetSlot })),
    })),
    winnerSeat,
    totals,
  })

  const history = await roundRecords(client, match.id)
  const scores = await scoresOf(client, match.id)
  const outcome = matchOutcome(scores, history)
  if (outcome.finished) {
    await finishMatch(client, match, outcome.winnerSeat, outcome.reason)
    return
  }
  await dealRefill(client, match)
  await client.query("UPDATE matches SET state = 'REFILL' WHERE id = $1", [match.id])
  await armDeadline(client, match.id) // окно на добор
}

/** Добор перед следующим раундом: по 2 игрока (+1 эффект перед раундами 2 и 3). */
async function dealRefill(client, match) {
  const nextRound = match.round + 1
  const effectCount = nextRound <= REFILL_EFFECT_ROUND_MAX ? 1 : 0
  for (const seat of [0, 1]) {
    await drawCards(client, match.id, seat, 'player', REFILL_PLAYERS)
    if (effectCount) await drawCards(client, match.id, seat, 'effect', effectCount)
  }
  await addEvent(client, match.id, 'deal', { kind: 'refill', round: nextRound, players: REFILL_PLAYERS, effects: effectCount })
}

async function drawCards(client, matchId, seat, kind, limit) {
  const typeCondition = kind === 'player' ? "cd.card_type = 'player'" : "cd.card_type IN ('buff','debuff')"
  const { rows } = await client.query(
    `SELECT mc.id, mc.zone_order
       FROM match_cards mc JOIN card_definitions cd ON cd.id = mc.definition_id
      WHERE mc.match_id = $1 AND mc.owner_seat = $2 AND mc.zone = 'deck' AND ${typeCondition}
      ORDER BY mc.zone_order
      LIMIT $3::int`,
    [matchId, seat, limit],
  )
  for (const row of rows) {
    const { rows: handRows } = await client.query(
      `SELECT coalesce(max(zone_order) + 1, 0) AS next FROM match_cards
        WHERE match_id = $1 AND owner_seat = $2 AND zone = 'hand'`,
      [matchId, seat],
    )
    await client.query("UPDATE match_cards SET zone = 'hand', zone_order = $1 WHERE id = $2", [handRows[0].next, row.id])
  }
}

/** Ход «добор»: сброс 1 игрока со стола и выкладка до 2 из руки. Оба готово — новый раунд. */
async function handleRefill(client, match, seat, payload, clientMoveId) {
  if (match.state !== 'REFILL') {
    throw new ApiError(409, 'WRONG_PHASE', 'Сейчас не фаза добора')
  }
  if (await moveAlreadyDone(client, match.id, match.round, seat, 'refill')) {
    throw new ApiError(409, 'MOVE_ALREADY_DONE', 'Вы уже сделали добор в этом раунде')
  }
  const myTable = await zoneCards(client, match.id, seat, 'table')
  const myHand = await zoneCards(client, match.id, seat, 'hand')

  const discardedSlot = Number(payload.discardedCardId)
  const discard = myTable.find((row) => row.slot === discardedSlot)
  if (!discard) throw badRequest('Сбросить можно только свою карту со стола')

  const placedSlots = Array.isArray(payload.placedCardIds) ? payload.placedCardIds.map(Number) : []
  if (placedSlots.length > REFILL_PLAYERS) throw badRequest('Выложить можно не больше двух игроков')
  const placed = []
  const seen = new Set()
  for (const slot of placedSlots) {
    const card = myHand.find((row) => row.slot === slot)
    if (!card || card.card_type !== 'player') throw badRequest('Выкладывать можно игроков из своей руки')
    if (seen.has(slot)) throw badRequest('Одну карту нельзя выложить дважды')
    seen.add(slot)
    placed.push(slot)
  }

  await addMove(client, match, seat, 'refill', 'REFILL', { discardedCardId: discardedSlot, placedCardIds: placed }, clientMoveId)
  const opponentMove = await moveExists(client, match.id, match.round, 1 - seat, 'refill')
  if (opponentMove) await applyRefills(client, match)
  else await armDeadline(client, match.id) // перезапуск окна: ждём добор соперника
}

/** Применение добора обоих игроков и переход в следующий раунд. */
async function applyRefills(client, match) {
  for (const seat of [0, 1]) {
    const row = await movePayload(client, match.id, match.round, seat, 'refill')
    const payload = row?.payload
    if (!payload) continue
    await client.query(
      `UPDATE match_cards SET zone = 'discard', zone_order = (SELECT coalesce(max(zone_order) + 1, 0) FROM match_cards mc2 WHERE mc2.match_id = match_cards.match_id AND mc2.zone = 'discard')
        WHERE match_id = $1 AND owner_seat = $2 AND slot = $3`,
      [match.id, seat, payload.discardedCardId],
    )
    let order = null
    for (const slot of payload.placedCardIds ?? []) {
      if (order === null) {
        const { rows } = await client.query(
          'SELECT coalesce(max(zone_order) + 1, 0) AS next FROM match_cards WHERE match_id = $1 AND owner_seat = $2 AND zone = $3',
          [match.id, seat, 'table'],
        )
        order = rows[0].next
      }
      await client.query(
        `UPDATE match_cards SET zone = 'table', zone_order = $2
          WHERE match_id = $1 AND owner_seat = $3 AND slot = $4 AND zone = 'hand'`,
        [match.id, order++, seat, slot],
      )
    }
  }
  await client.query("UPDATE matches SET state = 'BUFFS', round = round + 1 WHERE id = $1", [match.id])
  await armDeadline(client, match.id) // окно на бафы нового раунда
}

// ============================== выход и сдача ==============================
export function leaveMatch(user, matchId) {
  return tx(async (client) => {
    const match = await lockMatch(client, matchId)
    if (!match || match.state === 'FINISHED') return { ok: true }
    const seat = await seatOf(client, matchId, user.id)
    if (seat === null) return { ok: true }
    if (match.state === 'WAITING_GUEST') {
      // хост отменил матч до подключения гостя
      await finishMatch(client, match, null, 'cancelled')
    } else {
      // выход из начавшейся партии — победа остаётся сопернику
      await finishMatch(client, match, 1 - seat, 'opponent_left', { leftSeat: seat })
    }
    return { ok: true }
  })
}

export function surrenderMatch(user, matchId) {
  return tx(async (client) => {
    const match = await lockMatch(client, matchId)
    if (!match) throw new ApiError(404, 'MATCH_NOT_FOUND', 'Матч не найден')
    const seat = await seatOf(client, matchId, user.id)
    if (seat === null) throw new ApiError(403, 'NOT_PARTICIPANT', 'Вы не участник этого матча')
    if (match.state === 'FINISHED') return { ok: true, alreadyFinished: true }
    await finishMatch(client, match, 1 - seat, 'surrender', { seat })
    return { ok: true }
  })
}

async function finishMatch(client, match, winnerSeat, reason, extra = {}) {
  await client.query(
    'UPDATE matches SET state = $2, winner_seat = $3, finished_at = now(), phase_deadline = NULL, state_version = state_version + 1 WHERE id = $1',
    [match.id, 'FINISHED', winnerSeat],
  )
  await addEvent(client, match.id, 'finish', { reason, winnerSeat, ...extra })
}

// ============================== таймауты фаз ==============================
/** Места, которые ещё не сделали ход текущей фазы. */
async function pendingSeats(client, match) {
  if (match.state === 'TRAINER_PICK') {
    const { rows } = await client.query(
      'SELECT seat FROM match_participants WHERE match_id = $1 AND trainer_card_id IS NULL',
      [match.id],
    )
    return rows.map((row) => row.seat)
  }
  const moveType = match.state === 'BUFFS' ? 'play_buffs' : 'refill'
  const { rows } = await client.query(
    `SELECT mp.seat FROM match_participants mp
      WHERE mp.match_id = $1 AND NOT EXISTS (
        SELECT 1 FROM match_moves m
         WHERE m.match_id = mp.match_id AND m.seat = mp.seat AND m.round = $2 AND m.move_type = $3)`,
    [match.id, match.round, moveType],
  )
  return rows.map((row) => row.seat)
}

/**
 * Обход матчей с истёкшим окном фазы. Если все ожидающие на связи, окно
 * перезапускается (думать можно сколько угодно); если кто-то офлайн — матч
 * завершается: побеждает тот, кто успел сходить, без ходов обоих — ничья.
 * Вызывается по таймеру из index.js.
 */
export async function sweepTimeouts() {
  const now = Date.now()
  for (const [key, ts] of presence) {
    if (now - ts >= config.presenceWindowMs) presence.delete(key) // чистка протухших записей
  }
  const { rows } = await query(
    `SELECT id FROM matches
      WHERE state NOT IN ('WAITING_GUEST', 'FINISHED') AND phase_deadline IS NOT NULL AND phase_deadline < now()
      LIMIT 20`,
  )
  for (const { id } of rows) {
    try {
      let finished = false
      await tx(async (client) => {
        const match = await lockMatch(client, id)
        if (!match || match.state === 'FINISHED' || !match.phase_deadline) return
        if (match.phase_deadline > new Date()) return // окно перезапущено параллельным ходом
        const pending = await pendingSeats(client, match)
        const done = [0, 1].filter((seat) => !pending.includes(seat))
        if (pending.length && pending.every((seat) => isPresent(id, seat))) {
          await armDeadline(client, id) // ожидающие онлайн — ещё одно окно
          return
        }
        await finishMatch(client, match, done.length === 1 ? done[0] : null, 'timeout', { pending })
        finished = true
      })
      if (finished) wakeMatch(id)
    } catch (error) {
      console.error('sweepTimeouts:', error.message)
    }
  }
}

// ============================== выборки-помощники ==============================
// bigint из PostgreSQL приходит строкой — сразу приводим slot к числу.
const withNumericSlot = (row) => ({ ...row, slot: Number(row.slot) })

async function cardBySlot(client, matchId, slot) {
  const { rows } = await client.query(
    `SELECT mc.id, mc.slot, mc.owner_seat, mc.zone, mc.zone_order,
            cd.alias, cd.title, cd.card_type, cd.element, cd.base_strength, cd.trainer_coeff, cd.rarity, cd.effect, cd.perk, cd.image_path
       FROM match_cards mc JOIN card_definitions cd ON cd.id = mc.definition_id
      WHERE mc.match_id = $1 AND mc.slot = $2`,
    [matchId, slot],
  )
  return rows[0] ? withNumericSlot(rows[0]) : null
}

async function zoneCards(client, matchId, seat, zone) {
  const { rows } = await client.query(
    `SELECT mc.id, mc.slot, mc.owner_seat, mc.zone, mc.zone_order,
            cd.alias, cd.title, cd.card_type, cd.element, cd.base_strength, cd.trainer_coeff, cd.rarity, cd.effect, cd.perk, cd.image_path
       FROM match_cards mc JOIN card_definitions cd ON cd.id = mc.definition_id
      WHERE mc.match_id = $1 AND mc.owner_seat = $2 AND mc.zone = $3
      ORDER BY mc.zone_order, mc.slot`,
    [matchId, seat, zone],
  )
  return rows.map(withNumericSlot)
}

async function moveExists(client, matchId, round, seat, moveType) {
  return moveAlreadyDone(client, matchId, round, seat, moveType)
}

async function movePayload(client, matchId, round, seat, moveType) {
  const { rows } = await client.query(
    'SELECT payload FROM match_moves WHERE match_id = $1 AND round = $2 AND seat = $3 AND move_type = $4',
    [matchId, round, seat, moveType],
  )
  return rows[0] ?? null
}

async function moveEffectsToDiscard(client, matchId, seat, slots) {
  if (!slots.length) return
  for (const slot of slots) {
    await client.query(
      `UPDATE match_cards SET zone = 'discard', zone_order = (SELECT coalesce(max(zone_order) + 1, 0) FROM match_cards mc2 WHERE mc2.match_id = match_cards.match_id AND mc2.zone = 'discard')
        WHERE match_id = $1 AND owner_seat = $2 AND slot = $3 AND zone = 'hand'`,
      [matchId, seat, slot],
    )
  }
}

async function trainerOf(client, matchId, seat) {
  const { rows } = await client.query(
    `SELECT mc.id, mc.slot, cd.alias, cd.title, cd.card_type, cd.element, cd.trainer_coeff, cd.perk, cd.image_path
       FROM match_participants mp
       JOIN match_cards mc ON mc.id = mp.trainer_card_id
       JOIN card_definitions cd ON cd.id = mc.definition_id
      WHERE mp.match_id = $1 AND mp.seat = $2`,
    [matchId, seat],
  )
  return rows[0] ?? null
}

async function scoresOf(client, matchId) {
  const { rows } = await client.query(
    'SELECT seat, score FROM match_participants WHERE match_id = $1 ORDER BY seat',
    [matchId],
  )
  return [rows[0]?.score ?? 0, rows[1]?.score ?? 0]
}

async function roundRecords(client, matchId) {
  const { rows } = await client.query(
    `SELECT payload FROM match_events WHERE match_id = $1 AND type = 'resolve' ORDER BY id`,
    [matchId],
  )
  return rows.map((row) => ({ round: row.payload.round, winnerSeat: row.payload.winnerSeat }))
}

/** Разыгранные эффекты хода → представления карт с целью. */
async function playedViews(client, matchId, effects) {
  const views = []
  for (const item of effects) {
    const card = await cardBySlot(client, matchId, Number(item.cardId))
    if (!card) continue
    views.push({ card: playedCardView(card), targetSlot: Number(item.targetId) })
  }
  return views
}

// ============================== представления для клиента ==============================
export function cardView(card) {
  const view = {
    id: card.slot,
    alias: card.alias,
    title: card.title,
    kind: card.card_type,
    el: card.element,
    rar: card.rarity,
    perk: card.perk, // текст способности с макета
    art: card.image_path, // путь к изображению карты (относительный от корня сайта)
  }
  if (card.card_type === 'player') view.str = card.base_strength
  if (card.card_type === 'trainer') view.coef = Number(card.trainer_coeff)
  if (card.card_type === 'buff' || card.card_type === 'debuff') view.val = effectValue(card)
  return view
}

function playedCardView(card) {
  return { id: card.slot, alias: card.alias, title: card.title, kind: card.card_type, el: card.element, val: effectValue(card) }
}
