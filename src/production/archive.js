import { createHmac } from 'node:crypto'
import pg from 'pg'
import { check } from '../archive.js'
import { createArchiveTools } from './archive-tools.js'

const { Pool } = pg

function validateProfile(profile) {
  check(typeof profile === 'string' && /^[a-z][a-z0-9-]{0,23}$/.test(profile), 'Perfil inválido.')
}

function isIdentifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512
}

export function createArchive(pool, secret) {
  check(typeof secret === 'string' && secret.length >= 32, 'Falta una clave segura para el archivo.')
  const connections = new Map()
  const mac = (...parts) => createHmac('sha256', secret).update(JSON.stringify(parts)).digest('base64url')
  const password = (profile, purpose) => mac('database', profile, purpose)

  async function accountInfo(profile) {
    validateProfile(profile)
    const { rows } = await pool.query('SELECT * FROM wa.archive_info($1)', [profile])
    check(rows[0]?.active, 'Perfil no disponible.')
    return rows[0]
  }

  function accountPool(profile, account, purpose) {
    const letter = purpose === 'read' ? 'r' : 'w'
    const username = 'wa_' + letter + '_' + account.replaceAll('-', '')
    if (!connections.has(username)) {
      const accountConnections = new Pool({
        host: pool.options.host,
        port: pool.options.port,
        database: pool.options.database,
        ssl: pool.options.ssl,
        user: username,
        password: password(profile, purpose),
        application_name: purpose === 'read' ? 'wa-archive-reader' : 'wa-archive-receiver',
        max: 1,
        idleTimeoutMillis: 10_000,
        connectionTimeoutMillis: 5_000,
        statement_timeout: 8_000,
        allowExitOnIdle: true
      })
      // Un socket ocioso puede morir cuando PostgreSQL se reinicia.
      accountConnections.on('error', () => console.error('Conexión ociosa al archivo interrumpida.'))
      connections.set(username, accountConnections)
    }
    return connections.get(username)
  }

  return {
    async provision(profile, timeZone = 'Europe/Dublin') {
      validateProfile(profile)
      const { rows } = await pool.query('SELECT wa.provision_account($1,$2,$3,$4) AS id',
        [profile, timeZone, password(profile, 'read'), password(profile, 'receive')])
      return rows[0].id
    },

    async ingest(profile, event) {
      check(event?.kind === 'message' || event?.kind === 'delete', 'Evento inválido.')
      check(isIdentifier(event.chatId) && isIdentifier(event.id), 'Identificador de WhatsApp inválido.')
      const deleted = event.kind === 'delete'
      const seconds = event.sentAt ?? (deleted ? Math.floor(Date.now() / 1000) : undefined)
      check(Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 9_999_999_999, 'Fecha inválida.')
      check(deleted || (typeof event.text === 'string' && event.text.length <= 262_144), 'Texto inválido.')
      check(deleted || event.sender === null || isIdentifier(event.sender), 'Autor inválido.')
      if (!deleted && !event.text.trim()) return false

      const { id } = await accountInfo(profile)
      const alias = 'chat-' + mac('chat', profile, event.chatId).toLowerCase().replaceAll('_', '-')
      const author = event.sender == null
        ? 'Yo'
        : 'Contacto-' + mac('sender', profile, event.chatId, event.sender).slice(0, 10)
      const displayName = typeof event.chatName === 'string' ? event.chatName.replaceAll('\0', '').slice(0, 180).trim() : null
      const body = deleted ? '' : event.text.replaceAll('\0', '\uFFFD')
      const messageKey = mac('message', profile, event.chatId, event.id)
      const values = [alias, displayName, event.isGroup === true, messageKey, new Date(seconds * 1000), author, body, deleted]
      const { rows } = await accountPool(profile, id, 'receive').query(
        'SELECT wa.archive_ingest($1,$2,$3,$4,$5,$6,$7,$8) AS inserted', values)
      return rows[0].inserted
    },

    async tools(profile) {
      const { id } = await accountInfo(profile)
      return createArchiveTools(accountPool(profile, id, 'read'))
    },

    async setRetention(profile, days) {
      validateProfile(profile)
      check(Number.isInteger(days) && days >= 1 && days <= 3650, 'Elige entre 1 y 3650 días.')
      await pool.query('SELECT wa.archive_retention($1,$2)', [profile, days])
    },

    async prune() {
      const { rows } = await pool.query('SELECT wa.archive_prune() AS removed')
      return rows[0].removed
    },

    async disable(profile) {
      validateProfile(profile)
      await pool.query('SELECT wa.archive_disable($1)', [profile])
    },

    async summary(profile) {
      validateProfile(profile)
      const { rows } = await pool.query('SELECT * FROM wa.archive_summary($1)', [profile])
      return rows[0]
    },

    async close() {
      const pools = Array.from(connections.values())
      connections.clear()
      await Promise.all(pools.map(accountConnections => accountConnections.end()))
    }
  }
}
