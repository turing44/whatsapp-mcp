import { savedContacts } from './contact-sync.js'
import { openOutbox } from './outbox.js'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  DEFAULT_CONNECTION_CONFIG, DisconnectReason, WAProto, defaultReconnectPolicy,
  makeWASocket, useSqliteAuthState
} from 'baileys'
import { createMetadata, deletionEvent, isRevoke, messageEvent, phoneAddress, timestamp } from './events.js'

const HistoryType = WAProto.HistorySync.HistorySyncType
const retryDelays = [250, 1000, 3000]
const fatalDisconnects = new Set([
  DisconnectReason.forbidden, DisconnectReason.multideviceMismatch, DisconnectReason.connectionReplaced
])

async function privateSession(directory, openSession) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!(await lstat(directory)).isDirectory()) throw new Error('Directorio de sesión inválido.')
  await chmod(directory, 0o700)
  const dbPath = join(directory, 'session.sqlite')
  const file = await open(dbPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
  try {
    if (!(await file.stat()).isFile()) throw new Error('Archivo de sesión inválido.')
    await file.chmod(0o600)
  } finally {
    await file.close()
  }
  return openSession({ dbPath, driver: 'node:sqlite' })
}

function allowedHistory({ syncType, fileLength }, historyLimit) {
  if (syncType === HistoryType.NON_BLOCKING_DATA || syncType === HistoryType.PUSH_NAME) return true
  return historyLimit > 0 && (syncType === HistoryType.INITIAL_BOOTSTRAP || syncType === HistoryType.RECENT) &&
    !(Number(fileLength) > 16 * 1024 * 1024)
}

function registeredIdentity(creds) {
  // requestPairingCode temporarily sets me.id before the phone confirms.
  const primary = creds.account && phoneAddress(creds.me?.id)
  if (!primary) return
  const alternative = [creds.me.lid, creds.me.phoneNumber].map(phoneAddress)
    .find(jid => jid && jid.endsWith('@lid') !== primary.endsWith('@lid'))
  if (!alternative) return [primary]
  return primary.endsWith('@lid') ? [alternative, primary] : [primary, alternative]
}

export function createBaileysProvider({
  directory, onStatus, onEvent, verifyOwner: authorizeOwner, outbox, historyDays = 7, historyLimit = 1000
}, {
  readContacts = savedContacts, makeSocket = makeWASocket, openSession = useSqliteAuthState, wait = sleep, now = Date.now
} = {}) {
  if (typeof directory !== 'string' || !directory || typeof onStatus !== 'function' ||
      typeof onEvent !== 'function' || typeof authorizeOwner !== 'function')
    throw new TypeError('Configuración del proveedor de WhatsApp incompleta.')
  if (!Number.isInteger(historyDays) || historyDays < 0 || historyDays > 30 ||
      !Number.isInteger(historyLimit) || historyLimit < 0 || historyLimit > 2000)
    throw new RangeError('Límite de historial inicial inválido.')

  let current
  let lifecycle = Promise.resolve()
  const seconds = () => Math.floor(now() / 1000)
  const limit = historyDays === 0 ? 0 : historyLimit

  function serialize(operation) {
    const next = lifecycle.then(operation)
    lifecycle = next.catch(() => {})
    return next
  }

  function publish(state, details = {}) {
    onStatus({ state, ...details })
  }

  async function close(run, finalStatus) {
    if (run !== current) return
    run.stopping = true
    clearTimeout(run.retry)
    run.qr = undefined
    try {
      await run.socket?.destroy()
    } finally {
      try {
        await run.persisting
        await run.delivering
        await run.savingNames
      } finally {
        run.session.close()
        try {
          if (run.provisional.length) run.queue?.markLoss(run.provisional.length)
          run.queue?.stop()
        } finally {
          if (!outbox) run.queue?.close()
          current = undefined
        }
        if (finalStatus && !run.terminal) publish(finalStatus)
      }
    }
  }

  function terminal(run, state, reason) {
    if (run.terminal || run.stopping) return
    if (reason === 'outbox-failed') {
      try { run.queue?.markLoss() } catch { /* El panel también recibe el error de almacenamiento. */ }
    }
    run.terminal = true
    run.qr = undefined
    publish(state, { reason })
    void serialize(() => close(run)).catch(() => {})
  }

  async function assertOwner(run) {
    const confirmed = registeredIdentity(run.session.state.creds)
    if (!confirmed) throw new Error('La vinculación de WhatsApp todavía no está verificada.')
    if (run.holders && (!confirmed.some(jid => run.holders.includes(jid)) ||
        confirmed.some(jid => run.holders.some(known => known !== jid && known.split('@')[1] === jid.split('@')[1]))))
      throw new Error('La sesión pertenece a otra cuenta de WhatsApp.')
    if (!run.holders || confirmed.some(jid => !run.holders.includes(jid))) {
      const checked = await authorizeOwner(...confirmed)
      run.queueOwner = checked?.ownerId ?? confirmed[0]
      run.holders = confirmed
      for (const { owner, event } of run.provisional) {
        if (confirmed.includes(owner)) enqueue(run, event)
      }
      run.provisional = []
      run.provisionalBytes = 0
    }
  }

  function persist(run) {
    const save = run.persisting.then(async () => {
      if (run.terminal || !registeredIdentity(run.session.state.creds)) return false
      await assertOwner(run)
      if (run.terminal) return false
      // The library persists its mutable credentials object.
      if (!registeredIdentity(run.session.state.creds)?.every(jid => run.holders.includes(jid)))
        throw new Error('Cambió la identidad de la sesión de WhatsApp.')
      // The confirmed device no longer needs the provisional pairing code.
      delete run.session.state.creds.pairingCode
      await run.session.saveCreds()
      return true
    })
    run.persisting = save.catch(error => {
      terminal(run, 'error', error.code === 'RECEIVER_UNAVAILABLE' ? 'session-start-failed' : 'session-verification-failed')
      return false
    })
    return run.persisting
  }

  async function deliver(run, event) {
    for (let attempt = 0; ; attempt++) {
      try {
        await onEvent(event)
        return true
      } catch {
        if (run.terminal || run.stopping || attempt >= retryDelays.length) return false
        await wait(retryDelays[attempt])
        if (run.terminal || run.stopping) return false
      }
    }
  }

  // Un único consumidor por sesión. La fila se elimina después del ACK de PostgreSQL.
  function flush(run) {
    if (run.delivering || run.retry || !run.ready || run.terminal || run.stopping) return
    run.delivering = Promise.resolve().then(async () => {
      while (!run.terminal) {
        const item = run.queue.next([run.queueOwner])
        if (!item) {
          if (run.blocked && run.online) publish('connected')
          run.blocked = false
          return
        }
        if (!(await deliver(run, item.event))) {
          if (!run.stopping && !run.terminal) {
            run.blocked = true
            publish('error', { reason: 'archive-delivery-failed' })
            run.retry = setTimeout(() => {
              run.retry = undefined
              flush(run)
            }, 10000)
            run.retry.unref()
          }
          return
        }
        run.queue.confirm(item.id)
      }
    }).catch(() => terminal(run, 'error', 'outbox-failed')).finally(() => {
      run.delivering = undefined
    })
  }

  function enqueue(run, event) {
    if (!event || run.terminal || run.stopping) return
    const confirmed = registeredIdentity(run.session.state.creds)
    if (!confirmed) return
    const owner = run.holders ? confirmed.find(jid => run.holders.includes(jid)) : confirmed[0]
    if (!owner) return
    try {
      // Datos de la primera sincronización. Nunca escribir texto de un número aún no autorizado.
      if (!run.holders) {
        const bytes = Buffer.byteLength(JSON.stringify(event))
        if (run.provisional.length >= 2000 || run.provisionalBytes + bytes > 8 * 1024 * 1024) {
          run.queue.markLoss()
          return false
        }
        run.provisionalBytes += bytes
        run.provisional.push({ owner, event })
        return true
      }
      const accepted = run.queue.push(run.queueOwner, event)
      if (!accepted) {
        publish('error', { reason: 'archive-queue-full' })
        run.blocked = true
      }
      flush(run)
      return accepted
    } catch { terminal(run, 'error', 'outbox-failed') }
  }

  function acceptMessages(run, messages, history) {
    if (run.terminal || run.stopping) return
    if (!history) {
      for (const raw of messages ?? []) enqueue(run, messageEvent(raw, run.metadata))
      return
    }
    if (!limit || run.historyKeys.size >= limit) return
    const ordered = (messages ?? []).filter(message => {
      const sentAt = timestamp(message?.messageTimestamp)
      return sentAt && sentAt >= run.historySince && sentAt <= seconds() + 300
    }).sort((a, b) => Number(b.messageTimestamp) - Number(a.messageTimestamp))
    const recent = []
    for (const raw of ordered) {
      const event = messageEvent(raw, run.metadata)
      if (!event) continue
      const key = JSON.stringify([event.chatId, event.id, event.kind])
      if (run.historyKeys.has(key)) continue
      run.historyKeys.add(key)
      recent.push(event)
      if (run.historyKeys.size >= limit) break
    }
    for (const event of recent.reverse()) enqueue(run, event)
  }

  // No escribir la agenda en la cola duradera. El archivo selecciona únicamente
  // a los interlocutores que ya conoce. Los nuevos llevan su nombre en el mensaje.
  function saveNames(run, changes) {
    const saving = run.savingNames.then(async () => {
      await run.delivering
      let updated = 0
      for (let i = 0; i < changes.length; i += 250) {
        if (!run.holders || run.terminal || run.stopping || run !== current) throw Error('Sesión no disponible')
        updated += await onEvent({ kind: 'names', entries: changes.slice(i, i + 250) }) || 0
      }
      return updated
    })
    run.savingNames = saving.catch(() => {})
    return saving
  }

  async function refreshContacts() {
    const run = current
    if (!run?.online || !run.holders || run.stopping || run.terminal) throw Error('Sesión no disponible')
    const sequence = run.sequence
    const entries = await readContacts(run.socket)
    if (run !== current || run.sequence !== sequence || run.stopping || run.terminal) throw Error('Sesión modificada')
    const changes = run.metadata.contacts(entries, true)
    return saveNames(run, changes)
  }

  function observe(run) {
    const events = run.socket.ev
    const metadata = run.metadata
    events.on('creds.update', () => {
      if (registeredIdentity(run.session.state.creds)) void persist(run)
    })
    for (const type of ['contacts.upsert', 'contacts.update']) {
      events.on(type, entries => {
        metadata.update(entries, true)
        const names = metadata.contacts(entries)
        if (run.holders && names.length) void saveNames(run, names)
      })
    }
    for (const type of ['chats.upsert', 'chats.update', 'groups.upsert', 'groups.update'])
      events.on(type, entries => metadata.update(entries))
    events.on('lid-mapping.update', mapping => metadata.mapping(mapping))
    events.on('messages.upsert', ({ type, messages }) => {
      if (type === 'notify' || (type === 'append' && run.startedLinked)) {
        acceptMessages(run, messages, false)
      } else if (type === 'append') {
        // WhatsApp also labels messages caught up after a network outage
        // as append. Only messages predating this pairing use the initial cap.
        const history = []
        for (const raw of messages ?? []) {
          if (run.linkedAt && timestamp(raw?.messageTimestamp) >= run.linkedAt)
            enqueue(run, messageEvent(raw, metadata))
          else history.push(raw)
        }
        acceptMessages(run, history, true)
      }
    })
    events.on('messaging-history.set', ({ chats, contacts, messages, lidPnMappings }) => {
      for (const mapping of lidPnMappings ?? []) metadata.mapping(mapping)
      metadata.update(contacts)
      metadata.update(chats)
      acceptMessages(run, messages, true)
    })
    events.on('messages.delete', ({ keys }) => {
      // A bulk delete has no stable message IDs and cannot be mapped precisely.
      for (const key of keys ?? []) enqueue(run, deletionEvent(key, metadata, seconds()))
    })
    events.on('messages.update', updates => {
      for (const { key, update } of updates) {
        if (!isRevoke(update)) continue
        enqueue(run, deletionEvent(key, metadata, timestamp(update.messageTimestamp) ?? seconds()))
      }
    })
    events.on('connection.update', update => updateConnection(run, update))
  }

  function updateConnection(run, { connection, qr, isNewLogin, lastDisconnect }) {
    if (run.terminal || run.stopping) return
    if (connection === 'connecting') publish('connecting')
    if (isNewLogin) {
      run.qr = undefined
      publish('connecting')
    }
    if (typeof qr === 'string' && qr.length && qr.length <= 8192) {
      run.qr = qr
      if (!run.pairing) publish('qr', { qr })
    }
    if (connection === 'open') {
      run.qr = undefined
      const sequence = ++run.sequence
      if (!registeredIdentity(run.session.state.creds)) {
        terminal(run, 'error', 'unverified-session')
        return
      }
      void persist(run).then(saved => {
        if (!saved || run.terminal || run.stopping) return
        run.linkedAt ??= seconds()
        run.ready = true
        flush(run)
        if (sequence === run.sequence) {
          run.online = true
          try { run.queue.connected() } catch { return terminal(run, 'error', 'outbox-failed') }
          publish('connected')
        }
      })
    }
    if (connection === 'close') {
      run.online = false
      try { run.queue.disconnected() } catch { return terminal(run, 'error', 'outbox-failed') }
      run.qr = undefined
      ++run.sequence
      const status = lastDisconnect?.error?.output?.statusCode
      if (status === DisconnectReason.loggedOut) {
        terminal(run, 'logged_out', 'device-unlinked')
      } else if (fatalDisconnects.has(status)) {
        terminal(run, 'error', 'session-rejected')
      } else {
        publish('disconnected')
      }
    }
  }

  function start() {
    return serialize(async () => {
      if (current) return
      publish('connecting')
      let run
      try {
        const session = await privateSession(directory, openSession)
        run = {
          session, savingNames: Promise.resolve(), provisional: [], provisionalBytes: 0, persisting: Promise.resolve(),
          historyKeys: new Set(), historySince: seconds() - historyDays * 86400, sequence: 0
        }
        run.metadata = createMetadata(event => enqueue(run, event))
        current = run
        run.queue = outbox ?? openOutbox(directory, { now })
        run.queue.start()
        const creds = session.state.creds
        run.startedLinked = !!registeredIdentity(creds)
        if (registeredIdentity(creds)) {
          await assertOwner(run)
          run.ready = true
          flush(run)
        } else {
          if (creds.account) throw new Error('El dispositivo vinculado no tiene una identidad válida.')
          // A stopped code request must not be reloaded as a logged-in session.
          delete creds.me
          delete creds.pairingCode
          creds.registered = false
        }
        run.socket = makeSocket({
          auth: session.state,
          autoConnect: false,
          logger: DEFAULT_CONNECTION_CONFIG.logger.child({}, { level: 'silent' }),
          markOnlineOnConnect: false,
          syncFullHistory: false,
          shouldSyncHistoryMessage: message => allowedHistory(message, limit),
          getMessage: async () => undefined,
          defaultQueryTimeoutMs: 20000,
          reconnect(context) {
            if (run.terminal || run.stopping) return false
            return defaultReconnectPolicy({ ...context, isLoggedIn: !!registeredIdentity(creds) })
          }
        })
        observe(run)
        void run.socket.connect().catch(() => {
          if (!run.terminal && !run.stopping) terminal(run, 'disconnected', 'connection-closed')
        })
      } catch (error) {
        if (run) await close(run)
        publish('error', { reason: error.code === 'RECEIVER_DENIED' ? 'session-verification-failed' : 'session-start-failed' })
        throw new Error('No se pudo iniciar la sesión de WhatsApp.')
      }
    })
  }

  async function requestPairingCode(phone) {
    const normalized = typeof phone === 'string' ? phone.replace(/[()\s-]/g, '').replace(/^\+/, '') : ''
    if (!/^[1-9]\d{6,14}$/.test(normalized)) throw new Error('Introduce un número con prefijo internacional.')
    const run = current
    if (!run?.qr || run.terminal || run.stopping || registeredIdentity(run.session.state.creds))
      throw new Error('Espera a que aparezca el QR de vinculación.')
    if (run.pairing) throw new Error('Ya se está solicitando un código de vinculación.')
    run.pairing = true
    try {
      const code = await run.socket.requestPairingCode(normalized)
      if (run.stopping || run.terminal || current !== run || typeof code !== 'string' || !/^[A-Z0-9]{8}$/i.test(code))
        throw new Error('Código no disponible.')
      return code
    } catch {
      throw new Error('WhatsApp no pudo generar un código. Inténtalo otra vez.')
    } finally {
      run.pairing = false
      if (run.qr && !run.terminal && !run.stopping) publish('qr', { qr: run.qr })
    }
  }

  return { start, refreshContacts, stop: () => serialize(() => current && close(current, 'disconnected')), requestPairingCode }
}
