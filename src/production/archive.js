import { createHmac } from 'node:crypto'
import pg from 'pg'
import { check } from '../archive.js'
import { createArchiveTools } from './archive-tools.js'
import { createCrypto, equalToken } from './identity-crypto.js'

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
  const addressCrypto = createCrypto(secret)
  const mac = (...parts) => createHmac('sha256', secret).update(JSON.stringify(parts)).digest('base64url')
  const password = (profile, purpose) => mac('database', profile, purpose)
  const chatAlias = (profile, jid) => 'chat-' + mac('chat', profile, jid).toLowerCase().replaceAll('_', '-')
  const addressPurpose = profile => 'archive-contact-address:' + profile

  async function saveNames(db, profile, entries) {
    check(Array.isArray(entries) && entries.length <= 250, 'Lista de nombres no válida.')
    const names = entries.map(entry => {
      check(typeof entry?.id === 'string' && /^\d{1,70}@(s\.whatsapp\.net|lid)$/.test(entry.id) &&
        typeof entry.name === 'string' && entry.name.length <= 120 && !!entry.name.trim() &&
        !/[\x00-\x1f\x7f]/.test(entry.name), 'Nombre de contacto no válido.')
      return { alias: chatAlias(profile, entry.id), name: entry.name.trim() }
    })
    const { rows } = await db.query('SELECT wa.archive_save_names($1) AS updated', [JSON.stringify(names)])
    return rows[0].updated
  }

  async function accountInfo(profile, db = pool) {
    validateProfile(profile)
    const { rows } = await db.query('SELECT * FROM wa.archive_info($1)', [profile])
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

    async ingest(profile, event, db = pool) {
      if (event?.kind === 'names') {
        const { id } = await accountInfo(profile, db)
        return saveNames(accountPool(profile, id, 'receive'), profile, event.entries)
      }
      if (event?.kind === 'mapping') {
        check(typeof event.lid === 'string' && /^\d{1,60}@lid$/.test(event.lid) &&
          typeof event.pn === 'string' && /^\d{1,60}@s\.whatsapp\.net$/.test(event.pn), 'Equivalencia inválida.')
        const { id } = await accountInfo(profile, db)
        const { rows } = await accountPool(profile, id, 'receive').query(
          'SELECT wa.archive_map_contact($1,$2,$3,$4) AS inserted', [
            chatAlias(profile,event.lid), chatAlias(profile,event.pn),
            addressCrypto.seal(addressPurpose(profile),event.lid), addressCrypto.seal(addressPurpose(profile),event.pn)
          ])
        return rows[0].inserted
      }
      check(event?.kind === 'message' || event?.kind === 'delete', 'Evento inválido.')
      check(isIdentifier(event.chatId) && isIdentifier(event.id), 'Identificador de WhatsApp inválido.')
      const deleted = event.kind === 'delete'
      const seconds = event.sentAt ?? (deleted ? Math.floor(Date.now() / 1000) : undefined)
      check(Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 9_999_999_999, 'Fecha inválida.')
      check(deleted || (typeof event.text === 'string' && event.text.length <= 262_144), 'Texto inválido.')
      check(deleted || event.sender === null || isIdentifier(event.sender), 'Autor inválido.')
      if (!deleted && !event.text.trim()) return false

      const { id } = await accountInfo(profile, db)
      const alias = chatAlias(profile, event.chatId)
      const sender = deleted || event.sender == null ? null : chatAlias(profile, event.sender)
      const displayName = typeof event.chatName === 'string' ? event.chatName.replaceAll('\0', '').slice(0, 180).trim() : null
      const body = deleted ? '' : event.text.replaceAll('\0', '\uFFFD')
      const messageKey = mac('message-id', profile, event.id)
      const values = [alias, displayName, event.isGroup === true, messageKey, new Date(seconds * 1000), sender, body, deleted]
      const connection = await accountPool(profile, id, 'receive').connect()
      try {
        await connection.query('BEGIN')
        let addresses = [event.chatId]
        if (event.isGroup !== true) {
          const { rows } = await connection.query('SELECT wa.archive_contact_addresses($1) AS addresses', [alias])
          if (rows[0].addresses)
            addresses = rows[0].addresses.map(value => addressCrypto.open(addressPurpose(profile),value))
        }
        const legacyKeys = addresses.map(address => mac('message', profile, address, event.id))
        const { rows } = await connection.query(
          'SELECT wa.archive_ingest($1,$2,$3,$4,$5,$6,$7,$8,$9) AS inserted', [...values, legacyKeys])
        const contact = event.isGroup ? event.sender : event.chatId
        if (!deleted && contact && event.savedName)
          await saveNames(connection, profile, [{ id: contact, name: event.savedName }])
        await connection.query('COMMIT')
        return rows[0].inserted
      } catch (error) {
        await connection.query('ROLLBACK').catch(() => {})
        throw error
      } finally {
        connection.release()
      }
    },

    async tools(profile, coverage) {
      const { id } = await accountInfo(profile)
      const sign = data => mac('archive-cursor', profile, data)
      return createArchiveTools(accountPool(profile, id, 'read'), coverage, {
        encode: data => {
          const payload = Buffer.from(JSON.stringify(data)).toString('base64url')
          return payload + '.' + sign(payload)
        },
        decode: cursor => {
          const [payload, signature] = cursor.split('.')
          check(equalToken(sign(payload), signature), 'Cursor inválido.')
          return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
        }
      })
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
