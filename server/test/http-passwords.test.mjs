import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { readBody, sendJson, cookieSid, sessionCookie, clearSessionCookie, publicOrigin } from '../src/http.js'
import { hashPassword, verifyPassword } from '../src/passwords.js'
import { effectValue } from '../src/catalog.js'
import { catalogView } from '../src/views.js'
test('HTTP: JSON parsing supports split UTF-8 chunks and empty body', async () => {
  const bytes = Buffer.from(JSON.stringify({ message: 'Привет' }))
  assert.deepEqual(await readBody(Readable.from([bytes.subarray(0, 15), bytes.subarray(15)])), { message: 'Привет' })
  assert.deepEqual(await readBody(Readable.from([])), {})
})
test('HTTP: malformed JSON is rejected', async () => {
  await assert.rejects(readBody(Readable.from([Buffer.from('{')])), e => e.code === 'BAD_JSON')
})
for (const raw of ['null', '[]', '42', 'true', '"text"']) {
  test(`HTTP: non-object JSON body ${raw} is rejected`, async () => {
    await assert.rejects(readBody(Readable.from([Buffer.from(raw)])), e => e.code === 'BAD_JSON')
  })
}
test('HTTP: body limit is enforced', async () => {
  await assert.rejects(readBody(Readable.from([Buffer.alloc(10241)])), e => e.code === 'BODY_TOO_LARGE')
})
test('HTTP: JSON responses are not cached and preserve Unicode', () => {
  let status, headers, body
  sendJson({ writeHead: (s,h) => { status=s; headers=h }, end: b => { body=b } }, 201, { name: 'Игрок' })
  assert.equal(status, 201); assert.equal(headers['Cache-Control'], 'no-store'); assert.equal(JSON.parse(body).name, 'Игрок')
})
test('SESSION: cookie parser handles other cookies and missing session', () => {
  assert.equal(cookieSid({ headers: { cookie: 'other=42; sid=abc-def_12; x=y' } }), 'abc-def_12')
  assert.equal(cookieSid({ headers: {} }), undefined)
})
test('SESSION: HttpOnly / SameSite / Secure and logout cookie', () => {
  const secure = sessionCookie({ headers: { 'x-forwarded-proto': 'https' } }, 'id')['Set-Cookie']
  assert.match(secure, /HttpOnly/); assert.match(secure, /SameSite=Lax/); assert.match(secure, /; Secure/)
  assert.doesNotMatch(sessionCookie({ headers: {} }, 'id')['Set-Cookie'], /; Secure/)
  assert.match(clearSessionCookie()['Set-Cookie'], /Max-Age=0/)
})
test('HTTP: default and forwarded public origin', () => {
  assert.equal(publicOrigin({ headers: {} }), 'http://localhost')
  assert.equal(publicOrigin({ headers: { host: 'game.local', 'x-forwarded-proto': 'https' } }), 'https://game.local')
})
test('PASSWORD: salts differ, correct Unicode password verifies, wrong password fails', () => {
  const hash = hashPassword('Пароль_QA_123'), other = hashPassword('Пароль_QA_123')
  assert.match(hash, /^\$argon2id\$v=19\$/); assert.notEqual(hash, other)
  assert.equal(verifyPassword('Пароль_QA_123', hash), true)
  assert.equal(verifyPassword('incorrect', hash), false)
})
for (const value of [null, '', 'not-a-hash', '$argon2id$v=18$m=8,t=1,p=1$AA$AA']) {
  test(`PASSWORD: invalid PHC fails closed: ${String(value)}`, () => assert.equal(verifyPassword('password', value), false))
}
for (const [input, expected] of [[{}, 0], [{ effect: { deltaStrength: 3 } }, 3], [{ effect: { deltaOpponentStrength: -2 } }, 2], [{ effect: { deltaStrength: '4' } }, 4]]) {
  test(`CATALOG: effect value ${JSON.stringify(input)}`, () => assert.equal(effectValue(input), expected))
}
test('CATALOG: view contains only public fields and numeric coefficient', () => {
  const v = catalogView([{ id: 'private', alias: 'a', title: 'Тренер', card_type: 'trainer', element: null, base_strength: null, trainer_coeff: '1.40', rarity: 'R', effect: null, image_path: '/x.png' }], 7)
  assert.equal(v.contentVersion, 7); assert.equal(v.cards[0].trainerCoeff, 1.4); assert.equal('id' in v.cards[0], false)
})
