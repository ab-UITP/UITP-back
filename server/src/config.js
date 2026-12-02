// Конфигурация сервиса: окружение задаётся переменными (в Docker — docker-compose.yml).
export const config = {
  port: Number(process.env.PORT) || 3000,
  longPollMs: Number(process.env.LONG_POLL_MS) || 25_000,
  sessionTtlDays: Number(process.env.SESSION_TTL_DAYS) || 30,
  // окно на ход/переподключение: если ждущий игрок офлайн дольше — матч завершается
  phaseDeadlineSec: Number(process.env.PHASE_DEADLINE_SECONDS) || 60,
  // участник считается «на связи», пока его клиент опрашивает состояние не старше этого окна
  presenceWindowMs: Number(process.env.PRESENCE_WINDOW_MS) || 30_000,
  db: {
    host: process.env.PGHOST || '127.0.0.1',
    port: Number(process.env.PGPORT) || 5432,
    user: process.env.PGUSER || 'cardgame',
    password: process.env.PGPASSWORD || 'cardgame',
    database: process.env.PGDATABASE || 'cardgame',
  },
}
