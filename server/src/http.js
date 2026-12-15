// Примитивы HTTP: JSON-ответы, чтение тела, cookie-сессии.
const BODY_LIMIT = 10 * 1024

export function sendJson(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(body)
}

export function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > BODY_LIMIT) { reject(Object.assign(new Error('BODY_TOO_LARGE'), { code: 'BODY_TOO_LARGE' })); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('Expected JSON object')
        resolve(body)
      }
      catch { reject(Object.assign(new Error('BAD_JSON'), { code: 'BAD_JSON' })) }
    })
    req.on('error', reject)
  })
}

function readCookie(req, name) {
  const match = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([A-Za-z0-9_-]+)`))
  return match ? match[1] : undefined
}

export function sessionCookie(req, sid) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''
  return { 'Set-Cookie': `sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 3600}${secure}` }
}

export function clearSessionCookie() {
  return { 'Set-Cookie': 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' }
}

export function cookieSid(req) {
  return readCookie(req, 'sid')
}

/** Схема запроса и хост (для ссылок-приглашений): учитываем прокси nginx. */
export function publicOrigin(req) {
  const proto = req.headers['x-forwarded-proto'] || 'http'
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost'
  return `${proto}://${host}`
}
