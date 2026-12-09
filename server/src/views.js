// Сборка состояния матча для клиента: единый GET /matches/{id}/state
// отдаёт и «лобби»-поля (MatchState), и полное игровое состояние.
import { createHash } from 'node:crypto'
import { tx } from './db.js'
import { effectValue } from './catalog.js'
import { ApiError, cardView, touchPresence, isPresent } from './matches.js'

const STATUS_BY_STATE = {
  WAITING_GUEST: 'WAITING',
  TRAINER_PICK: 'READY',
  BUFFS: 'READY',
  REFILL: 'READY',
  FINISHED: 'CLOSED',
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Текст итога матча — свой для каждой из сторон. */
function resultReason(finish, viewerSeat, scores, names) {
  const nameOf = (seat) => names[seat] ?? ''
  const winner = finish?.winnerSeat ?? null
  switch (finish?.reason) {
    case 'score': return `${nameOf(winner)} первым набрал 3 победы`
    case 'tiebreak': return `Счёт ${scores[0]} : ${scores[1]}, решил четвёртый раунд`
    case 'draw': return 'Ничья: равный счёт и ничья в четвёртом раунде'
    case 'surrender': return viewerSeat === finish.seat ? 'Вы сдались' : `${nameOf(finish.seat)} сдался`
    case 'opponent_left': return `${nameOf(finish.leftSeat)} покинул матч`
    case 'timeout': {
      const left = Array.isArray(finish.pending) && finish.pending.length === 1 ? finish.pending[0] : null
      if (winner !== null && left !== null) {
        return viewerSeat === winner ? `${nameOf(left)} отключился и не вернулся` : 'Вы отключились и не успели вернуться'
      }
      return 'Матч завершён по таймауту: оба игрока офлайн'
    }
    case 'cancelled': return 'Матч отменён'
    default: return ''
  }
}

/**
 * Полное состояние матча.
 * @param user   текущий пользователь (может быть не участником — тогда только «лобби»-поля)
 * @param code   сырой код приглашения; нужен не-участникам, пока матч ждёт гостя
 * @param origin схема и хост запроса — для ссылок-приглашений
 */
export async function matchState(user, matchId, code, origin) {
  return tx(async (client) => {
    const { rows: matchRows } = await client.query('SELECT * FROM matches WHERE id = $1', [matchId])
    const match = matchRows[0]
    if (!match) throw new ApiError(404, 'MATCH_NOT_FOUND', 'Ссылка больше не работает: матч отменён или не существует')

    const { rows: participants } = await client.query(
      `SELECT mp.seat, mp.score, mp.user_id, mp.trainer_card_id, u.nickname AS name
         FROM match_participants mp JOIN users u ON u.id = mp.user_id
        WHERE mp.match_id = $1 ORDER BY mp.seat`,
      [matchId],
    )
    const mySeat = participants.find((row) => row.user_id === user.id)?.seat ?? null
    const codeOk = match.invite_token !== null && code !== undefined && sha256(String(code)) === match.invite_token
    const allowed = mySeat !== null || (match.state === 'WAITING_GUEST' && codeOk)
    if (!allowed) throw new ApiError(404, 'MATCH_NOT_FOUND', 'Ссылка больше не работает: матч отменён или не существует')

    const names = [participants[0]?.name ?? null, participants[1]?.name ?? null]
    const { rows: eventRows } = await client.query(
      `SELECT type, payload FROM match_events WHERE match_id = $1 AND type IN ('resolve','finish') ORDER BY id`,
      [matchId],
    )
    const resolves = eventRows.filter((row) => row.type === 'resolve')
    const finish = eventRows.findLast((row) => row.type === 'finish')?.payload ?? null

    const base = {
      matchId,
      inviteLink: `${origin}/m/${matchId}`,
      status: STATUS_BY_STATE[match.state],
      closeReason: finish?.reason === 'cancelled' ? 'CANCELLED' : finish?.reason === 'opponent_left' ? 'LEFT' : null,
      hostName: names[0],
      guestName: names[1],
      youAre: mySeat === null ? null : mySeat === 0 ? 'host' : 'guest',
      stateVersion: Number(match.state_version),
    }

    // Не-участник смотрит приглашение: игровых полей в ответе нет.
    if (mySeat === null) return base

    // участник опросил состояние — отмечаем присутствие для индикатора «онлайн» и таймаутов
    touchPresence(matchId, mySeat)

    const { rows: cardRows } = await client.query(
      `SELECT mc.id, mc.slot, mc.owner_seat, mc.zone, mc.zone_order,
              cd.alias, cd.title, cd.card_type, cd.element, cd.base_strength, cd.trainer_coeff, cd.rarity, cd.effect, cd.perk, cd.image_path
         FROM match_cards mc JOIN card_definitions cd ON cd.id = mc.definition_id
        WHERE mc.match_id = $1
        ORDER BY mc.slot`,
      [matchId],
    )
    const { rows: moveRows } = await client.query(
      `SELECT seat, move_type, payload FROM match_moves
        WHERE match_id = $1 AND round = $2 AND move_type IN ('play_buffs','refill')`,
      [matchId, match.round],
    )
    const cards = cardRows.map((row) => ({ ...row, slot: Number(row.slot) })) // bigint приходит строкой
    const buffsMoveOf = (seat) => moveRows.find((row) => row.seat === seat && row.move_type === 'play_buffs') ?? null
    const refillMoveOf = (seat) => moveRows.find((row) => row.seat === seat && row.move_type === 'refill') ?? null
    const cardBySlot = (slot) => cards.find((row) => row.slot === slot) ?? null
    const cardById = (id) => cards.find((row) => row.id === id) ?? null

    const playedOf = (seat) => {
      const move = buffsMoveOf(seat)
      if (!move) return []
      return (move.payload?.effects ?? [])
        .map((item) => {
          const card = cardBySlot(Number(item.cardId))
          return card
            ? { card: { ...cardView(card), val: effectValue(card) }, target: Number(item.targetId) }
            : null
        })
        .filter(Boolean)
    }

    const seatView = (seat, isViewer) => {
      const mine = cards.filter((row) => row.owner_seat === seat)
      const zone = (zone) => mine.filter((row) => row.zone === zone).sort((a, b) => a.zone_order - b.zone_order)
      const trainerCard = cardById(participants[seat]?.trainer_card_id)
      const deckPlayers = mine.filter((row) => row.zone === 'deck' && row.card_type === 'player').length
      const deckEffects = mine.filter((row) => row.zone === 'deck' && ['buff', 'debuff'].includes(row.card_type)).length
      if (isViewer) {
        return {
          seat,
          name: participants[seat]?.name ?? '',
          trainers: zone('hand').filter((row) => row.card_type === 'trainer').map(cardView),
          trainer: trainerCard ? cardView(trainerCard) : null,
          table: zone('table').filter((row) => row.card_type === 'player').map(cardView),
          handP: zone('hand').filter((row) => row.card_type === 'player').map(cardView),
          handB: zone('hand').filter((row) => ['buff', 'debuff'].includes(row.card_type)).map(cardView),
          deck: { players: deckPlayers, effects: deckEffects },
          played: playedOf(seat),
          submitted: buffsMoveOf(seat) !== null,
          refillDone: refillMoveOf(seat) !== null,
        }
      }
      return {
        seat,
        name: participants[seat]?.name ?? '',
        trainer: trainerCard ? cardView(trainerCard) : null,
        table: zone('table').filter((row) => row.card_type === 'player').map(cardView),
        handBCount: zone('hand').filter((row) => ['buff', 'debuff'].includes(row.card_type)).length,
        playedCount: playedOf(seat).length,
        submitted: buffsMoveOf(seat) !== null,
        refillDone: refillMoveOf(seat) !== null,
      }
    }

    const scores = [participants[0]?.score ?? 0, participants[1]?.score ?? 0]
    const drawEvents = await client.query(
      `SELECT payload FROM match_events WHERE match_id = $1 AND type = 'deal' AND payload->>'kind' = 'refill' ORDER BY id DESC LIMIT 1`,
      [matchId],
    )
    const lastDraw = drawEvents.rows[0]?.payload ?? null

    return {
      ...base,
      phase: match.state,
      round: match.round,
      contentVersion: match.content_version,
      scores,
      // окно на завершение текущей фазы: клиент показывает таймер и окно переподключения
      deadline: match.phase_deadline ? match.phase_deadline.toISOString() : null,
      opponentOnline: isPresent(matchId, 1 - mySeat),
      finished: match.state === 'FINISHED'
        ? {
            winnerSeat: match.winner_seat,
            reason: finish?.reason ?? null,
            youWon: match.winner_seat === mySeat,
            resultReason: resultReason(finish, mySeat, scores, names),
          }
        : null,
      you: seatView(mySeat, true),
      opponent: seatView(1 - mySeat, false),
      lastRound: resolves.length ? resolves[resolves.length - 1].payload : null,
      rounds: resolves.map((row) => ({
        round: row.payload.round,
        seat0: row.payload.totals?.[0] ?? 0,
        seat1: row.payload.totals?.[1] ?? 0,
        winnerSeat: row.payload.winnerSeat ?? null,
      })),
      lastDraw: lastDraw && lastDraw.round === match.round + 1
        ? { players: lastDraw.players, effects: lastDraw.effects }
        : null,
    }
  })
}

/** Публичный каталог: GET /api/v1/catalog. */
export function catalogView(cardsByVersion, contentVersion) {
  return {
    contentVersion,
    cards: cardsByVersion.map((card) => ({
      alias: card.alias,
      title: card.title,
      type: card.card_type,
      element: card.element,
      baseStrength: card.base_strength,
      trainerCoeff: card.trainer_coeff === null ? null : Number(card.trainer_coeff),
      rarity: card.rarity,
      effect: card.effect,
      perk: card.perk,
      imagePath: card.image_path,
    })),
  }
}
