// E2E-смоук API «Поликарты»: полная партия между двумя игроками поверх реального PostgreSQL.
// Запуск: API=http://127.0.0.1:3100 PGHOST=... PGPORT=... node test/smoke.mjs
import { randomInt, randomUUID } from 'node:crypto'
import pg from 'pg'

const API = process.env.API ?? 'http://127.0.0.1:3100'

let passed = 0
let failed = 0
function check(cond, label, extra = '') {
  if (cond) { passed++; console.log(`  ok  ${label}`) }
  else { failed++; console.error(`FAIL  ${label}${extra ? ` — ${extra}` : ''}`) }
}

// ---------- мини-клиент с cookie-банкой на пользователя ----------
function makeUser() {
  let cookie = ''
  const call = async (method, path, body) => {
    const res = await fetch(`${API}/api/v1${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    for (const header of res.headers.getSetCookie?.() ?? []) {
      const pair = header.split(';')[0]
      if (pair.startsWith('sid=')) cookie = pair
    }
    let json = null
    try { json = await res.json() } catch { /* пустое тело */ }
    return { status: res.status, json }
  }
  return { call, cookie: () => cookie }
}

const strongest = (cards) => cards.slice().sort((a, b) => (b.str ?? 0) - (a.str ?? 0))[0]
const weakest = (cards) => cards.slice().sort((a, b) => (a.str ?? 0) - (b.str ?? 0))[0]

async function registerUser(name, password = 'пароль-12345678') {
  const user = makeUser()
  const res = await user.call('POST', '/auth/register', { name, password })
  if (res.status !== 201) throw new Error(`register ${name}: ${JSON.stringify(res.json)}`)
  return user
}

const ownState = async (player, matchId) => (await player.call('GET', `/matches/${matchId}/state`)).json

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
// Для секции таймаутов сервер запускается с PHASE_DEADLINE_SECONDS=2 и PRESENCE_WINDOW_MS=1000:
// ждём дольше, чем дедлайн + период обходчика (5 c).
const TIMEOUT_WAIT_MS = Number(process.env.TIMEOUT_WAIT_MS) || 8000

/** Ход «бафы»: игрок сам читает своё состояние и разыгрывает все эффекты из руки. */
async function playBuffs(player, matchId) {
  const state = await ownState(player, matchId)
  const effects = state.you.handB.map((card) => ({
    cardId: card.id,
    targetId: (card.kind === 'buff' ? strongest(state.you.table) : strongest(state.opponent.table))?.id,
  }))
  return player.call('POST', `/matches/${matchId}/moves`, {
    type: 'play_buffs',
    clientMoveId: randomUUID(),
    payload: { effects },
  })
}

/** Ход «добор»: сброс самого слабого со стола, выкладка всей руки с игроками. */
async function refill(player, matchId) {
  const state = await ownState(player, matchId)
  return player.call('POST', `/matches/${matchId}/moves`, {
    type: 'refill',
    clientMoveId: randomUUID(),
    payload: { discardedCardId: weakest(state.you.table).id, placedCardIds: state.you.handP.map((card) => card.id) },
  })
}

async function main() {
  // ============================== аккаунты ==============================
  console.log('== аккаунты ==')
  const suffix = randomInt(100000)
  const aliceName = `alya_${suffix}`   // логин подчинён CHECK users_login_format: ASCII
  const bobName = `borya_${suffix}`
  const alice = await registerUser(aliceName)
  const bob = await registerUser(bobName)

  check(true, 'регистрация двух игроков')
  const dup = await makeUser().call('POST', '/auth/register', { name: aliceName, password: 'пароль-12345678' })
  check(dup.status === 409 && dup.json?.error === 'NAME_TAKEN', 'повтор имени → 409 NAME_TAKEN')
  const shortPass = await makeUser().call('POST', '/auth/register', { name: `short_one_${suffix}`, password: '1234' })
  check(shortPass.status === 400, 'короткий пароль → 400')
  const badName = await makeUser().call('POST', '/auth/register', { name: `кириллица-${suffix}`, password: 'пароль-12345678' })
  check(badName.status === 400, 'кириллический логин → 400 (ограничение схемы БД)')
  const me = await alice.call('GET', '/me')
  check(me.status === 200 && me.json?.name === aliceName, 'GET /me отдаёт имя')
  const anon = await makeUser().call('GET', '/me')
  check(anon.status === 401, 'GET /me без сессии → 401')
  const badLogin = await makeUser().call('POST', '/auth/login', { name: aliceName, password: 'неверный-пароль' })
  check(badLogin.status === 401, 'неверный пароль → 401')
  const relogin = await makeUser().call('POST', '/auth/login', { name: aliceName, password: 'пароль-12345678' })
  check(relogin.status === 200, 'повторный вход работает')

  // ============================== каталог ==============================
  console.log('== каталог ==')
  const catalog = await alice.call('GET', '/catalog')
  check(catalog.status === 200 && catalog.json?.cards?.length === 54, 'GET /catalog → 54 карты')
  const playerCards = catalog.json.cards.filter((card) => card.type === 'player')
  const trainerCards = catalog.json.cards.filter((card) => card.type === 'trainer')
  const effectCards = catalog.json.cards.filter((card) => card.type === 'buff' || card.type === 'debuff')
  check(playerCards.length === 30 && trainerCards.length === 6 && effectCards.length === 18, 'в каталоге 30 игроков, 6 тренеров и 18 эффектов')
  check(catalog.json.cards.every((card) => typeof card.title === 'string' && card.title.length > 0), 'у всех карт есть title')
  check(catalog.json.cards.every((card) => typeof card.imagePath === 'string' && card.imagePath.startsWith('/cards/')), 'у всех карт есть ссылка на изображение /cards/…')
  check(playerCards.every((card) => ['R', 'SR', 'SSR'].includes(card.rarity) && card.baseStrength >= 550), 'у игроков редкость и сила по макетам (550..2000)')

  // ============================== создание и приглашение ==============================
  console.log('== матч: приглашение ==')
  const created = await alice.call('POST', '/matches', {})
  check(created.status === 201 && /^[0-9a-f-]{36}$/.test(created.json?.matchId ?? ''), 'матч создан, matchId — uuid')
  const matchId = created.json.matchId
  const code = new URL(created.json.inviteLink).searchParams.get('code')
  check(!!code && code.length === 6, 'в inviteLink есть 6-значный код приглашения', created.json.inviteLink)

  const hostLobby = await alice.call('GET', `/matches/${matchId}/state`)
  check(hostLobby.json?.youAre === 'host' && hostLobby.json?.status === 'WAITING', 'хост видит лобби WAITING')
  const stranger = await registerUser(`stranger_${suffix}`)
  const noCode = await stranger.call('GET', `/matches/${matchId}/state`)
  check(noCode.status === 404, 'посторонний без кода → 404 (не подглядывает)')
  const withCode = await bob.call('GET', `/matches/${matchId}/state?code=${code}`)
  check(withCode.status === 200 && withCode.json?.youAre === null && withCode.json?.status === 'WAITING', 'гость с кодом видит приглашение')
  const badJoin = await stranger.call('POST', `/matches/${matchId}/join`, { code: 'ZZZZZZ' })
  check(badJoin.status === 404, 'join с неверным кодом → 404')

  // ============================== подключение и раздача ==============================
  console.log('== матч: подключение ==')
  const joined = await bob.call('POST', `/matches/${matchId}/join`, { code })
  check(joined.status === 200 && joined.json?.phase === 'TRAINER_PICK', 'гость подключился, фаза TRAINER_PICK')
  const deal = joined.json
  check(deal.you.table.length === 3 && deal.you.handP.length === 0, 'раздача: 3 игрока на столе')
  check(deal.you.handB.length === 2 && deal.you.trainers.length === 6, 'раздача: 2 эффекта и 6 тренеров в руке')
  check(deal.you.deck.players === 27 && deal.you.deck.effects === 16, 'раздача: в колодах 27 игроков и 16 эффектов')
  check(deal.you.table.every((card) => typeof card.art === 'string' && card.art.startsWith('/cards/')), 'карты на столе несут ссылку на изображение')
  check(deal.opponent?.table?.length === 3, 'у соперника тоже 3 на столе')
  const hostView = await alice.call('GET', `/matches/${matchId}/state`)
  check(hostView.json?.youAre === 'host' && hostView.json?.phase === 'TRAINER_PICK' && hostView.json?.status === 'READY', 'хост переведён в READY/TRAINER_PICK')
  const strangerState = await stranger.call('GET', `/matches/${matchId}/state?code=${code}`)
  check(strangerState.status === 404, 'после старта код больше не даёт доступ посторонним')

  // ============================== выбор тренера ==============================
  console.log('== матч: выбор тренера ==')
  const aliceTrainer = hostView.json.you.trainers[1]
  const bobTrainer = deal.you.trainers[1]
  const pickA = await alice.call('POST', `/matches/${matchId}/moves`, { type: 'pick_trainer', clientMoveId: randomUUID(), payload: { trainerCardId: aliceTrainer.id } })
  check(pickA.status === 201 && pickA.json?.phase === 'TRAINER_PICK', 'первый тренер выбран, фаза ещё ждёт второго', JSON.stringify(pickA.json))
  const pickB = await bob.call('POST', `/matches/${matchId}/moves`, { type: 'pick_trainer', clientMoveId: randomUUID(), payload: { trainerCardId: bobTrainer.id } })
  check(pickB.status === 201 && pickB.json?.phase === 'BUFFS' && pickB.json?.round === 1, 'оба выбрали → фаза BUFFS раунд 1', JSON.stringify(pickB.json))
  const pickTwice = await alice.call('POST', `/matches/${matchId}/moves`, { type: 'pick_trainer', clientMoveId: randomUUID(), payload: { trainerCardId: aliceTrainer.id } })
  check(pickTwice.status === 409 && pickTwice.json?.error === 'WRONG_PHASE', 'повторный выбор тренера → 409')
  check(pickB.json.you.trainer?.id === bobTrainer.id && pickB.json.opponent.trainer?.id === aliceTrainer.id, 'тренеры видны обеим сторонам')

  // ============================== четыре раунда ==============================
  console.log('== матч: партия ==')
  let state = pickB.json // вид Бори
  let steps = 0
  while (state.phase !== 'FINISHED' && steps < 20) {
    const currentRound = state.round
    if (state.phase === 'BUFFS') {
      const r1 = await playBuffs(alice, matchId)
      check(r1.status === 201, `раунд ${currentRound}: Аля сдала бафы`, JSON.stringify(r1.json))
      const replay = await alice.call('POST', `/matches/${matchId}/moves`, {
        type: 'play_buffs', clientMoveId: randomUUID(), payload: { effects: [] },
      })
      check(replay.status === 409 && replay.json?.error === 'MOVE_ALREADY_DONE', `раунд ${currentRound}: повторный ход → 409`)
      const r2 = await playBuffs(bob, matchId)
      const after = r2.status === 201 ? r2.json : null
      check(r2.status === 201, `раунд ${currentRound}: Боря сдал бафы`, JSON.stringify(r2.json))
      if (!after) break
      if (after.phase === 'REFILL') {
        check(!!after.lastRound && typeof after.lastRound?.totals?.[0] === 'number', `раунд ${currentRound}: расчёт раунда в lastRound`)
        // регресс: сыгранные эффекты должны попадать в расчёт (бафы/дебафы не нули)
        const snap = after.lastRound
        const playedEffects = snap.seats?.reduce((n, s) => n + (s.played?.length ?? 0), 0) ?? 0
        if (playedEffects > 0) {
          const counted = snap.seats.some((s) => (s.calc?.buffs ?? 0) > 0 || (s.calc?.debuffs ?? 0) > 0)
          check(counted, `раунд ${currentRound}: бафы/дебафы учтены в расчёте`,
            `played=${playedEffects}, calc=${JSON.stringify(snap.seats?.map((s) => s.calc))}`)
          const sumsOk = snap.seats.every((s) =>
            Math.abs(s.calc.base + s.calc.trainer + s.calc.advPts + s.calc.buffs - s.calc.debuffs - s.calc.total) <= 1)
          check(sumsOk, `раунд ${currentRound}: итог = база + тренер + преимущество + бафы − дебафы`)
        }
        check(after.rounds.at(-1)?.round === currentRound, `раунд ${currentRound}: история раундов пополнилась`)
        state = after
      } else if (after.phase === 'FINISHED') {
        state = after
        break
      } else {
        check(false, `раунд ${currentRound}: неожиданная фаза после готовности`, JSON.stringify(after.phase))
        break
      }
    } else if (state.phase === 'REFILL') {
      check(state.you.handP.length === 2 && state.you.handB.length === (currentRound < 3 ? 1 : 0),
        `раунд ${currentRound}: добор — 2 игрока${currentRound < 3 ? ' и 1 эффект' : ' (без эффектов)'}`,
        `handP=${state.you.handP.length} handB=${state.you.handB.length}`)
      const f1 = await refill(alice, matchId)
      check(f1.status === 201, `раунд ${currentRound}: Аля сделала добор`, JSON.stringify(f1.json))
      const f2 = await refill(bob, matchId)
      const afterRefill = f2.status === 201 ? f2.json : null
      check(f2.status === 201, `раунд ${currentRound}: Боря сделал добор`, JSON.stringify(f2.json))
      if (!afterRefill) break
      if (afterRefill.phase === 'BUFFS') {
        check(afterRefill.round === currentRound + 1, `добор применён: раунд ${afterRefill.round}`)
        check(afterRefill.you.table.length === currentRound + 3, `стол вырос до ${afterRefill.you.table.length} карт`)
        state = afterRefill
      } else if (afterRefill.phase === 'FINISHED') {
        state = afterRefill
        break
      } else {
        check(false, `раунд ${currentRound}: после добора ожидался новый раунд`, JSON.stringify(afterRefill.phase))
        break
      }
    } else {
      check(false, 'неожиданная фаза в цикле партии', state.phase)
      break
    }
    steps++
  }

  check(state.phase === 'FINISHED', 'матч дошёл до FINISHED', `фаза: ${state.phase} после ${state.rounds.length} раундов`)
  const finish = state.finished
  check(!!finish && (typeof finish.winnerSeat === 'number' || finish.winnerSeat === null), 'итог матча заполнен')
  check(!!finish?.resultReason, `текст итога: «${finish?.resultReason}»`)
  const winnerName = finish?.winnerSeat === 0 ? state.hostName : finish?.winnerSeat === 1 ? state.guestName : null
  const decided = state.rounds.filter((round) => round.winnerSeat !== null).length
  check(state.scores[0] + state.scores[1] === decided || finish?.reason === 'score', `счёт ${state.scores.join(':')} сходится с историей (${decided} решённых раундов)`)
  if (winnerName) check(winnerName === (finish?.youWon ? state.you.name : state.opponent.name), 'youWon согласован с winnerSeat')
  check(state.you.table.length + state.you.handP.length + state.you.deck.players <= 30, 'карты не размножились')

  // ============================== БД: журналы ==============================
  console.log('== БД: журналы ==')
  const db = new pg.Client({ host: process.env.PGHOST || '/tmp', port: Number(process.env.PGPORT) || 5433, user: process.env.PGUSER || 'cardgame', password: process.env.PGPASSWORD || 'cardgame', database: process.env.PGDATABASE || 'cardgame' })
  await db.connect()
  const moves = await db.query('SELECT move_type, count(*)::int AS n FROM match_moves WHERE match_id = $1 GROUP BY move_type', [matchId])
  const byType = Object.fromEntries(moves.rows.map((row) => [row.move_type, row.n]))
  check(byType.pick_trainer === 2 && byType.play_buffs >= 2 && byType.refill >= 2, 'журнал ходов: 2 тренера, бафы и доборы', JSON.stringify(byType))
  const events = await db.query('SELECT type, count(*)::int AS n FROM match_events WHERE match_id = $1 GROUP BY type', [matchId])
  const byEvent = Object.fromEntries(events.rows.map((row) => [row.type, row.n]))
  check(byEvent.deal >= 1 && byEvent.resolve >= 1 && byEvent.finish === 1, 'события: deal/resolve/finish', JSON.stringify(byEvent))
  const matchRow = await db.query('SELECT state, winner_seat, round FROM matches WHERE id = $1', [matchId])
  check(matchRow.rows[0]?.state === 'FINISHED' && matchRow.rows[0]?.winner_seat === finish?.winnerSeat, 'matches.state/winner_seat согласованы')
  const moveTotal = await db.query('SELECT count(*)::int AS n FROM match_moves WHERE match_id = $1', [matchId])
  check(moveTotal.rows[0].n === Object.values(byType).reduce((a, b) => a + b, 0), 'нет дублей ходов')
  await db.end()

  // ============================== long-poll ==============================
  console.log('== long-poll ==')
  const m2 = await alice.call('POST', '/matches', {})
  const match2 = m2.json.matchId
  const code2 = new URL(m2.json.inviteLink).searchParams.get('code')
  await bob.call('POST', `/matches/${match2}/join`, { code: code2 })
  const s2 = await ownState(bob, match2)
  const version = s2.stateVersion
  const started = Date.now()
  const poll = fetch(`${API}/api/v1/matches/${match2}/state?since=${version}`, { headers: { Cookie: alice.cookie() } })
  // Аля в это время выбирает тренера → long-poll должен проснуться сразу
  await alice.call('POST', `/matches/${match2}/moves`, { type: 'pick_trainer', clientMoveId: randomUUID(), payload: { trainerCardId: s2.opponent.trainer ? s2.opponent.trainer.id : (await ownState(alice, match2)).you.trainers[0].id } })
  const pollRes = await poll
  const pollJson = await pollRes.json()
  const waited = Date.now() - started
  check(waited < 5000, `long-poll проснулся за ${waited} мс`, `${waited} мс`)
  check(pollJson.stateVersion > version, 'long-poll вернул новую версию')

  // ============================== сдача и отмена ==============================
  console.log('== сдача и отмена ==')
  const surr = await alice.call('POST', `/matches/${match2}/surrender`, {})
  check(surr.status === 200 && surr.json?.phase === 'FINISHED' && surr.json?.finished?.winnerSeat === 1, 'сдача: победа присуждена сопернику')
  check(!!surr.json?.finished?.resultReason, `текст сдачи: «${surr.json?.finished?.resultReason}»`)
  const surrAgain = await alice.call('POST', `/matches/${match2}/surrender`, {})
  check(surrAgain.status === 200, 'повторная сдача безвредна')

  const m3 = await alice.call('POST', '/matches', {})
  const cancel = await alice.call('POST', `/matches/${m3.json.matchId}/leave`, {})
  check(cancel.status === 200, 'отмена матча до подключения')
  const cancelled = await alice.call('GET', `/matches/${m3.json.matchId}/state`)
  check(cancelled.json?.status === 'CLOSED' && cancelled.json?.closeReason === 'CANCELLED', 'отменённый матч закрыт CANCELLED')

  // выход посреди партии
  const m4 = await alice.call('POST', '/matches', {})
  const code4 = new URL(m4.json.inviteLink).searchParams.get('code')
  await bob.call('POST', `/matches/${m4.json.matchId}/join`, { code: code4 })
  const s4 = await ownState(alice, m4.json.matchId)
  await alice.call('POST', `/matches/${m4.json.matchId}/moves`, { type: 'pick_trainer', clientMoveId: randomUUID(), payload: { trainerCardId: s4.you.trainers[0].id } })
  const leftMid = await alice.call('POST', `/matches/${m4.json.matchId}/leave`, {})
  const afterLeave = await bob.call('GET', `/matches/${m4.json.matchId}/state`)
  check(leftMid.status === 200 && afterLeave.json?.status === 'CLOSED' && afterLeave.json?.closeReason === 'LEFT' && afterLeave.json?.finished?.winnerSeat === 1, 'выход из партии — победа гостю, closeReason LEFT')

  // ============================== таймауты фаз ==============================
  console.log('== таймауты фаз ==')
  // офлайн-соперник: хост выбрал тренера, гость пропал и не вернулся — победа хосту
  const m5 = await alice.call('POST', '/matches', {})
  const match5 = m5.json.matchId
  const code5 = new URL(m5.json.inviteLink).searchParams.get('code')
  await bob.call('POST', `/matches/${match5}/join`, { code: code5 })
  const s5 = await ownState(alice, match5)
  check(typeof s5.deadline === 'string' && !Number.isNaN(Date.parse(s5.deadline)), 'в состоянии есть deadline фазы')
  check(typeof s5.opponentOnline === 'boolean', 'в состоянии есть opponentOnline')
  await alice.call('POST', `/matches/${match5}/moves`, { type: 'pick_trainer', clientMoveId: randomUUID(), payload: { trainerCardId: s5.you.trainers[0].id } })
  await sleep(TIMEOUT_WAIT_MS) // гость состояние не опрашивает — presence протухает
  const t5 = await alice.call('GET', `/matches/${match5}/state`)
  check(t5.json?.phase === 'FINISHED' && t5.json?.finished?.reason === 'timeout' && t5.json?.finished?.winnerSeat === 0,
    'офлайн-гость проиграл по таймауту', JSON.stringify(t5.json?.finished))
  check(/отключился/.test(t5.json?.finished?.resultReason ?? ''), `текст таймаута: «${t5.json?.finished?.resultReason}»`)
  const t5b = await bob.call('GET', `/matches/${match5}/state`)
  check(t5b.json?.finished?.youWon === false && /не успели вернуться/.test(t5b.json?.finished?.resultReason ?? ''),
    'вернувшемуся гостю объясняют поражение', JSON.stringify(t5b.json?.finished))

  // онлайн-соперник: клиент опрашивает состояние — окно перезапускается, матч живёт
  const m6 = await alice.call('POST', '/matches', {})
  const match6 = m6.json.matchId
  const code6 = new URL(m6.json.inviteLink).searchParams.get('code')
  await bob.call('POST', `/matches/${match6}/join`, { code: code6 })
  const s6 = await ownState(alice, match6)
  await alice.call('POST', `/matches/${match6}/moves`, { type: 'pick_trainer', clientMoveId: randomUUID(), payload: { trainerCardId: s6.you.trainers[0].id } })
  const keepAlive = setInterval(() => { ownState(bob, match6).catch(() => {}) }, 300) // Боря «на связи»
  await sleep(TIMEOUT_WAIT_MS)
  clearInterval(keepAlive)
  const t6 = await bob.call('GET', `/matches/${match6}/state`)
  // при дедлайне 2 c и обходчике раз в 5 c сохранённое окно может на мгновение отставать —
  // важен сам факт: матч жив и окно присутствует
  check(t6.json?.phase === 'TRAINER_PICK' && typeof t6.json?.deadline === 'string',
    'онлайн-игрок не наказывается: матч жив, окно перезапускается', JSON.stringify({ phase: t6.json?.phase, deadline: t6.json?.deadline }))
  await bob.call('POST', `/matches/${match6}/leave`, {}) // убираем тестовый матч

  // ============================== выход из аккаунта ==============================
  console.log('== logout ==')
  const out = await alice.call('POST', '/auth/logout', {})
  const meAfter = await alice.call('GET', '/me')
  check(out.status === 200 && meAfter.status === 401, 'logout гасит сессию')

  console.log(`\nитог: ${passed} ok, ${failed} fail`)
  process.exit(failed ? 1 : 0)
}

main().catch((error) => {
  console.error('SMOKE CRASHED:', error)
  process.exit(1)
})
