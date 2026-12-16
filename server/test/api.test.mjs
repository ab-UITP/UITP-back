// Real HTTP + real PostgreSQL. Refuses to run against any non-QA database.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
const API = process.env.QA_API || 'http://127.0.0.1:3189'
if (!/^http:\/\/127\.0\.0\.1:(3189|3190)$/.test(API) || process.env.PGPORT !== '55439') throw new Error('Use isolated QA API and PGPORT=55439')
const db = new pg.Pool({ host: '127.0.0.1', port: 55439, user: 'cardgame', password: 'cardgame', database: 'cardgame', max: 3 })
const prefix = `qa_${Date.now().toString(36)}`
let users, counter = 0
function user(base = API) {
  let cookie = ''
  return {
    get cookie() { return cookie },
    set cookie(v) { cookie = v },
    async call(method, route, body, options = {}) {
      const response = await fetch(`${base}/api/v1${route}`, {
        method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...options.headers },
        body: method === 'GET' || method === 'HEAD' ? undefined : options.raw !== undefined ? options.raw : body === undefined ? undefined : JSON.stringify(body),
        // Pure-JS Argon2 under V8 instrumentation is much slower than an uninstrumented run.
        // Authentication latency is not an acceptance criterion of these correctness tests.
        signal: AbortSignal.timeout(route.startsWith('/auth/') ? 60000 : 12000),
      })
      const setCookie = response.headers.getSetCookie()
      if (setCookie.length) cookie = setCookie.at(-1).split(';')[0]
      const text = await response.text()
      let json; try { json = JSON.parse(text) } catch { json = null }
      return { status: response.status, json, text, headers: response.headers }
    },
  }
}
async function register(base = API) {
  const u = user(base); u.name = `${prefix}_${++counter}`
  assert.equal((await u.call('POST', '/auth/register', { name: u.name, password: 'Qa_password_123' })).status, 201)
  return u
}
before(async () => { users = await Promise.all([register(), register(), register()]) })
after(async () => { await db.end() })
async function lobby(host = users[0]) {
  const r = await host.call('POST', '/matches', {}); assert.equal(r.status, 201)
  return { id: r.json.matchId, code: new URL(r.json.inviteLink).searchParams.get('code'), host }
}
async function pair() {
  const m = await lobby(); m.guest = users[1]
  assert.equal((await m.guest.call('POST', `/matches/${m.id}/join`, { code: m.code })).status, 200)
  return m
}
async function state(m, u = m.host) {
  const r = await u.call('GET', `/matches/${m.id}/state`); assert.equal(r.status, 200); return r.json
}
async function move(m, u, type, payload, clientMoveId = randomUUID()) {
  return u.call('POST', `/matches/${m.id}/moves`, { type, payload, clientMoveId })
}
async function buffsPhase(m) {
  for (const u of [m.host, m.guest]) {
    const s = await state(m, u)
    assert.equal((await move(m, u, 'pick_trainer', { trainerCardId: s.you.trainers[0].id })).status, 201)
  }
  return state(m)
}
async function counts(id) {
  const { rows } = await db.query(`SELECT state,state_version,(SELECT count(*)::int FROM match_moves WHERE match_id=$1) AS moves,(SELECT count(*)::int FROM match_events WHERE match_id=$1) AS events FROM matches WHERE id=$1`, [id])
  return rows[0]
}
test('API: health checks database and catalog contains valid public definitions', async () => {
  assert.equal((await user().call('GET', '/health')).json.db, 'up')
  const r = await user().call('GET', '/catalog'); assert.equal(r.status, 200)
  assert.equal(r.json.cards.length, 54); assert.equal(new Set(r.json.cards.map(c => c.alias)).size, r.json.cards.length)
  assert.ok(r.json.cards.every(c => c.title && c.imagePath && !('password_hash' in c)))
})
for (const [method, route, expected] of [['POST', '/health', 401], ['GET', '/auth/login', 405], ['GET', '/no-route', 401], ['GET', '/me', 401], ['POST', '/matches', 401]]) {
  test(`API: anonymous ${method} ${route} is rejected (${expected})`, async () => assert.equal((await user().call(method, route, {})).status, expected))
}
for (const name of ['', 'ab', 'a'.repeat(51), 'Аня', "a'; DROP TABLE users;--"]) {
  test(`AUTH: reject invalid login ${JSON.stringify(name)}`, async () => assert.equal((await user().call('POST', '/auth/register', { name, password: 'Qa_password_123' })).status, 400))
}
test('AUTH: duplicate login is rejected case-insensitively', async () => {
  const r = await user().call('POST', '/auth/register', { name: users[0].name.toUpperCase(), password: 'Qa_password_123' })
  assert.equal(r.status, 409)
})
test('AUTH: short password, wrong password, and SQL-shaped login fail', async () => {
  assert.equal((await user().call('POST', '/auth/register', { name: `${prefix}_short`, password: '1234567' })).status, 400)
  assert.equal((await user().call('POST', '/auth/login', { name: users[0].name, password: 'wrong-password' })).status, 401)
  assert.equal((await user().call('POST', '/auth/login', { name: "' OR '1'='1", password: 'Qa_password_123' })).status, 401)
})
for (const [name, body] of [['null body', null], ['array login', { name: [`${prefix}_coerced`], password: 'Qa_password_123' }], ['object password', { name: `${prefix}_object`, password: {} }]]) {
  test(`REGRESSION B02: registration rejects ${name} with 4xx`, async () => {
    const r = await user().call('POST', '/auth/register', body)
    assert.ok(r.status >= 400 && r.status < 500, `expected 4xx, got ${r.status}: ${r.text}`)
  })
}
test('AUTH: malformed JSON is 400 and API stays alive', async () => {
  assert.equal((await user().call('POST', '/auth/login', undefined, { raw: '{' })).status, 400)
  assert.equal((await user().call('GET', '/health')).status, 200)
})
test('AUTH: invalid field types cannot create users or sessions', async () => {
  const totals = async () => (await db.query('SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM sessions) AS sessions')).rows[0]
  const initial = await totals()
  for (const route of ['/auth/register', '/auth/login']) {
    for (const value of [null, [], {}, true, 12345678]) {
      for (const field of ['name', 'password']) {
        const body = { name: users[0].name, password: 'Qa_password_123', [field]: value }
        assert.equal((await user().call('POST', route, body)).status, 400, `${route}: ${field}=${JSON.stringify(value)}`)
      }
    }
    for (const body of [{}, { name: users[0].name }, { password: 'Qa_password_123' }]) {
      assert.equal((await user().call('POST', route, body)).status, 400)
    }
  }
  assert.deepEqual(await totals(), initial)
})

test('API: non-object JSON bodies are rejected across auth, joins and moves', async () => {
  const m = await pair(), initial = await counts(m.id)
  for (const route of ['/auth/register', '/auth/login', `/matches/${m.id}/join`, `/matches/${m.id}/moves`]) {
    for (const body of [null, [], 'text', 42, true]) {
      const r = await m.host.call('POST', route, body)
      assert.equal(r.status, 400, `${route}: ${JSON.stringify(body)}`)
      assert.equal(r.json.error, 'BAD_JSON')
    }
  }
  assert.deepEqual(await counts(m.id), initial)
})
test('SESSION: bad UUID and expired session cannot access me', async () => {
  const bad = user(); bad.cookie = 'sid=old-prototype-cookie'
  assert.equal((await bad.call('GET', '/me')).status, 401)
  const u = await register(); const sid = u.cookie.slice(4)
  await db.query("UPDATE sessions SET expires_at=now()-interval '1 second' WHERE id=$1", [sid])
  assert.equal((await u.call('GET', '/me')).status, 401)
  assert.equal((await db.query('SELECT * FROM sessions WHERE id=$1', [sid])).rowCount, 0)
})
test('SESSION: login creates a new session; logout invalidates copied cookie', async () => {
  const u = await register(), old = u.cookie
  const r = await u.call('POST', '/auth/login', { name: u.name, password: 'Qa_password_123' })
  assert.equal(r.status, 200); assert.notEqual(u.cookie, old)
  assert.match(r.headers.get('set-cookie'), /HttpOnly/)
  const copy = user(); copy.cookie = u.cookie
  await u.call('POST', '/auth/logout', {})
  assert.equal((await copy.call('GET', '/me')).status, 401)
})
test('MATCH: invitation code is hashed in DB and outsider sees lobby only', async () => {
  const m = await lobby(), r = await users[2].call('GET', `/matches/${m.id}/state?code=${m.code}`)
  assert.equal(r.status, 200); assert.equal(r.json.youAre, null)
  for (const key of ['you', 'opponent', 'lastRound', 'rounds']) assert.equal(key in r.json, false)
  const row = (await db.query('SELECT invite_token FROM matches WHERE id=$1', [m.id])).rows[0]
  assert.notEqual(row.invite_token, m.code); assert.equal(row.invite_token.length, 64)
})
test('MATCH: outsider without correct invitation is rejected', async () => {
  const m = await lobby()
  assert.equal((await users[2].call('GET', `/matches/${m.id}/state`)).status, 404)
  assert.equal((await users[2].call('POST', `/matches/${m.id}/join`, { code: 'WRONG' })).status, 404)
})
test('MATCH: concurrent guests cannot occupy the same seat twice', async () => {
  const m = await lobby()
  const responses = await Promise.all(users.slice(1).map(u => u.call('POST', `/matches/${m.id}/join`, { code: m.code })))
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409])
  assert.equal((await db.query('SELECT * FROM match_participants WHERE match_id=$1', [m.id])).rowCount, 2)
  assert.equal((await db.query("SELECT * FROM match_events WHERE match_id=$1 AND type='deal'", [m.id])).rowCount, 1)
})
test('MATCH: rejoin is idempotent and code grants no outsider access after start', async () => {
  const m = await pair(), initial = await counts(m.id)
  assert.equal((await m.guest.call('POST', `/matches/${m.id}/join`, { code: m.code })).status, 200)
  assert.deepEqual(await counts(m.id), initial)
  assert.equal((await users[2].call('GET', `/matches/${m.id}/state?code=${m.code}`)).status, 404)
})
for (const action of ['moves', 'surrender', 'leave']) {
  test(`ACCESS: stranger cannot ${action} in another match`, async () => {
    const m = await pair(), initial = await counts(m.id)
    const r = await users[2].call('POST', `/matches/${m.id}/${action}`, { type: 'pick_trainer', clientMoveId: randomUUID(), payload: {} })
    // leave intentionally accepts a non-participant as a harmless no-op.
    assert.equal(r.status, action === 'leave' ? 200 : 403); assert.deepEqual(await counts(m.id), initial)
  })
}
test('PRIVACY: neither player receives opponent hand or deck in any initial view', async () => {
  const m = await pair()
  for (const u of [m.host, m.guest]) {
    const s = await state(m, u)
    for (const k of ['handP', 'handB', 'trainers', 'deck', 'played']) assert.equal(k in s.opponent, false)
    assert.equal(s.you.table.length, 3); assert.equal(s.you.handB.length, 2); assert.equal(s.you.trainers.length, 6)
    assert.equal(s.you.deck.players, 27); assert.equal(JSON.stringify(s).includes('seed'), false)
  }
})
test('MOVES: wrong phase, foreign card and missing move id do not mutate state', async () => {
  const m = await pair(), guest = await state(m, m.guest), initial = await counts(m.id)
  assert.equal((await move(m, m.host, 'refill', {})).status, 409)
  assert.equal((await move(m, m.host, 'pick_trainer', { trainerCardId: guest.you.trainers[0].id })).status, 400)
  assert.equal((await move(m, m.host, 'unknown', {})).status, 400)
  assert.equal((await move(m, m.host, 'pick_trainer', {}, '')).status, 400)
  assert.deepEqual(await counts(m.id), initial)
})
test('MOVES: simultaneous duplicate clientMoveId applies exactly once', async () => {
  const m = await pair(), s = await state(m), id = randomUUID()
  const r = await Promise.all([move(m,m.host,'pick_trainer',{ trainerCardId:s.you.trainers[0].id },id), move(m,m.host,'pick_trainer',{ trainerCardId:s.you.trainers[0].id },id)])
  assert.deepEqual(r.map(x=>x.status).sort(), [200,201])
  assert.equal((await counts(m.id)).moves,1)
})
test('MOVES: reused clientMoveId with another payload cannot apply another trainer', async () => {
  const m = await pair(), s = await state(m), id = randomUUID()
  await move(m,m.host,'pick_trainer',{ trainerCardId:s.you.trainers[0].id },id)
  const initial=await counts(m.id)
  assert.equal((await move(m,m.host,'pick_trainer',{ trainerCardId:s.you.trainers[1].id },id)).status,200)
  assert.deepEqual(await counts(m.id),initial)
  assert.equal((await state(m)).you.trainer.id,s.you.trainers[0].id)
})
test('MOVES: illegal effect targets, duplicate cards, and missing hand cards are rejected', async () => {
  const m=await pair(),s=await buffsPhase(m),initial=await counts(m.id),card=s.you.handB[0]
  const badTarget=card.kind==='buff'?s.opponent.table[0].id:s.you.table[0].id
  const goodTarget=card.kind==='buff'?s.you.table[0].id:s.opponent.table[0].id
  for (const effects of [[{cardId:card.id,targetId:badTarget}],[{cardId:card.id,targetId:goodTarget},{cardId:card.id,targetId:goodTarget}],[{cardId:-1,targetId:goodTarget}],Array(7).fill({cardId:card.id,targetId:goodTarget})]) {
    assert.equal((await move(m,m.host,'play_buffs',{effects})).status,400)
    assert.deepEqual(await counts(m.id),initial)
  }
})
test('REGRESSION B04: non-array effects must be rejected without committing an empty move', async () => {
  const m=await pair();await buffsPhase(m);const initial=await counts(m.id)
  const r=await move(m,m.host,'play_buffs',{effects:'invalid'})
  assert.equal(r.status,400);assert.deepEqual(await counts(m.id),initial)
})
test('MOVES: invalid payloads preserve state and allow a corrected retry', async () => {
  const m = await pair(), s = await buffsPhase(m), initial = await counts(m.id), id = randomUUID()
  for (const payload of [undefined, null, [], 'invalid', true, 42, {}, { effects: null }, { effects: {} }, { effects: true }, { effects: 42 }]) {
    assert.equal((await move(m, m.host, 'play_buffs', payload, id)).status, 400)
    assert.deepEqual(await counts(m.id), initial)
    assert.deepEqual((await state(m)).you.handB, s.you.handB)
  }
  assert.equal((await move(m, m.host, 'play_buffs', { effects: [] }, id)).status, 201)
  const applied = await counts(m.id)
  assert.equal(applied.moves, initial.moves + 1)
  // A committed id still replays its result even if the retry payload is malformed.
  assert.equal((await move(m, m.host, 'play_buffs', { effects: 'invalid' }, id)).status, 200)
  assert.deepEqual(await counts(m.id), applied)
})
test('REGRESSION B01: real API includes exact buff/debuff values in round calculation', async () => {
  const m=await pair();await buffsPhase(m)
  // Deterministic fixture in THIS QA match: guarantee a known +3 buff and -2 debuff.
  const hostState=await state(m),guestState=await state(m,m.guest)
  const buff=hostState.you.handB[0],debuff=guestState.you.handB[0]
  const original=(await db.query('SELECT slot,definition_id FROM match_cards WHERE match_id=$1 AND slot=ANY($2::bigint[])',[m.id,[buff.id,debuff.id]])).rows
  const buffDef = await db.query("INSERT INTO card_definitions(content_version,alias,title,card_type,rarity,effect,image_path) VALUES(1,$1,'QA buff','buff','R','{\"deltaStrength\":3}','/cards/effect/01.webp') RETURNING id",[`${prefix}_buff`])
  await db.query('UPDATE match_cards SET definition_id=$1 WHERE match_id=$2 AND slot=$3',[buffDef.rows[0].id,m.id,buff.id])
  const debuffDef = await db.query("INSERT INTO card_definitions(content_version,alias,title,card_type,rarity,effect,image_path) VALUES(1,$1,'QA debuff','debuff','R','{\"deltaOpponentStrength\":-2}','/cards/effect/02.webp') RETURNING id",[`${prefix}_debuff`])
  await db.query('UPDATE match_cards SET definition_id=$1 WHERE match_id=$2 AND slot=$3',[debuffDef.rows[0].id,m.id,debuff.id])
  try {
    await move(m,m.host,'play_buffs',{effects:[{cardId:buff.id,targetId:hostState.you.table[0].id}]})
    const r=await move(m,m.guest,'play_buffs',{effects:[{cardId:debuff.id,targetId:hostState.you.table[0].id}]})
    assert.equal(r.status,201)
    const host=r.json.lastRound.seats.find(s=>s.seat===0)
    assert.equal(host.calc.buffs,3);assert.equal(host.calc.debuffs,2)
    const trained=host.table.reduce((n,c)=>n+c.str*(host.trainer.el===null||host.trainer.el===c.el?host.trainer.coef:1),0)
    assert.equal(host.calc.total,Math.round(trained*host.calc.adv+3-2))
  } finally {
    for(const row of original)await db.query('UPDATE match_cards SET definition_id=$1 WHERE match_id=$2 AND slot=$3',[row.definition_id,m.id,row.slot])
    await db.query('DELETE FROM card_definitions WHERE id=ANY($1::uuid[])',[[buffDef.rows[0].id,debuffDef.rows[0].id]])
  }
})
test('REFILL: wrong discard, duplicate placement and foreign card do not commit', async () => {
  const m=await pair();await buffsPhase(m)
  await move(m,m.host,'play_buffs',{effects:[]});await move(m,m.guest,'play_buffs',{effects:[]})
  const s=await state(m),initial=await counts(m.id)
  for(const payload of [{discardedCardId:s.opponent.table[0].id,placedCardIds:[]},{discardedCardId:s.you.table[0].id,placedCardIds:[s.you.handP[0].id,s.you.handP[0].id]},{discardedCardId:s.you.table[0].id,placedCardIds:[s.opponent.table[0].id]},{discardedCardId:s.you.table[0].id,placedCardIds:[1,2,3]}]) {
    assert.equal((await move(m,m.host,'refill',payload)).status,400);assert.deepEqual(await counts(m.id),initial)
  }
})
test('MATCH: simultaneous ready resolves only once; both clients receive consistent totals',async()=>{
  const m=await pair();await buffsPhase(m)
  const responses=await Promise.all([move(m,m.host,'play_buffs',{effects:[]}),move(m,m.guest,'play_buffs',{effects:[]})])
  assert.ok(responses.every(r=>r.status===201))
  const a=await state(m),b=await state(m,m.guest)
  assert.deepEqual(a.scores,b.scores);assert.deepEqual(a.lastRound,b.lastRound)
  assert.equal((await db.query("SELECT * FROM match_events WHERE match_id=$1 AND type='resolve'",[m.id])).rowCount,1)
})
test('LONG-POLL: waits for an actual move then returns a newer version',async()=>{
  const m=await pair(),s=await state(m),started=Date.now()
  const poll=m.guest.call('GET',`/matches/${m.id}/state?since=${s.stateVersion}`)
  await new Promise(resolve=>setTimeout(resolve,100))
  await move(m,m.host,'pick_trainer',{trainerCardId:s.you.trainers[0].id})
  const r=await poll;assert.ok(r.json.stateVersion>s.stateVersion);assert.ok(Date.now()-started<4000)
})
test('MATCH: surrender is idempotent and winner is correct for both viewers',async()=>{
  const m=await pair(),r=await m.host.call('POST',`/matches/${m.id}/surrender`,{})
  assert.equal(r.json.finished.winnerSeat,1);assert.equal(r.json.finished.youWon,false)
  const initial=await counts(m.id)
  assert.equal((await m.host.call('POST',`/matches/${m.id}/surrender`,{})).status,200)
  assert.deepEqual(await counts(m.id),initial);assert.equal((await state(m,m.guest)).finished.youWon,true)
})
test('MATCH: cancellation and leaving award the documented result',async()=>{
  const a=await lobby();await a.host.call('POST',`/matches/${a.id}/leave`,{})
  assert.equal((await state(a)).closeReason,'CANCELLED')
  assert.equal((await users[1].call('POST',`/matches/${a.id}/join`,{code:a.code})).status,409)
  const b=await pair();await b.guest.call('POST',`/matches/${b.id}/leave`,{})
  assert.equal((await state(b)).finished.winnerSeat,0)
  assert.equal((await move(b,b.host,'play_buffs',{effects:[]})).status,409)
})
test('REGRESSION B05: null moves body returns 4xx, not an internal error',async()=>{
  const m=await pair(),r=await m.host.call('POST',`/matches/${m.id}/moves`,null)
  assert.ok(r.status>=400&&r.status<500,`expected 4xx, got ${r.status}: ${r.text}`)
})
