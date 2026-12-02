// Пароли: Argon2id в формате PHC ($argon2id$...), как требует схема БД (users.password_hash).
// Чистый JS (@noble/hashes) — без нативных модулей, чтобы образ собирался на любом базовом слое.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { argon2id } from '@noble/hashes/argon2'

const TIME_COST = 2          // t
const MEMORY_KIB = 19_456    // m: 19 МиБ, рекомендация OWASP
const PARALLELISM = 1        // p
const HASH_LEN = 32

function b64noPad(buffer) {
  return Buffer.from(buffer).toString('base64url')
}

export function hashPassword(password) {
  const salt = randomBytes(16)
  const hash = argon2id(Buffer.from(password, 'utf8'), salt, { t: TIME_COST, m: MEMORY_KIB, p: PARALLELISM, dkLen: HASH_LEN })
  return `$argon2id$v=19$m=${MEMORY_KIB},t=${TIME_COST},p=${PARALLELISM}$${b64noPad(salt)}$${b64noPad(hash)}`
}

export function verifyPassword(password, phc) {
  const match = /^\$argon2id\$v=(\d+)\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/.exec(phc ?? '')
  if (!match) return false
  const [, version, m, t, p, saltB64, hashB64] = match
  if (version !== '19') return false
  const expected = Buffer.from(hashB64, 'base64url')
  const actual = argon2id(Buffer.from(password, 'utf8'), Buffer.from(saltB64, 'base64url'), {
    m: Number(m), t: Number(t), p: Number(p), dkLen: expected.length,
  })
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}
