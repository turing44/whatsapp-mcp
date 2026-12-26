import { makeWASocket, useSqliteAuthState, defaultReconnectPolicy, DEFAULT_CONNECTION_CONFIG } from 'baileys'
import QRCode from 'qrcode'
import { check, receiver, UserError } from './archive.js'
import { sync } from './drive.js'

export function socketOptions(state) {
  return {
    auth: state, autoConnect: false, markOnlineOnConnect: false,
    logger: DEFAULT_CONNECTION_CONFIG.logger.child({}, { level:'silent' }),
    syncFullHistory: false, shouldSyncHistoryMessage: () => false,
    getMessage: async () => undefined
  }
}

export async function listen(config, db, discover) {
  if (discover) check(process.stdout.isTTY, 'El QR y los identificadores requieren una terminal privada.')
  else check(Object.values(config.chats).some(c => c.jid), 'Configura al menos un jid en private/config.json.')
  const session = await useSqliteAuthState({ dbPath:'private/session.sqlite', driver:'node:sqlite' })
  const { promise, resolve } = Promise.withResolvers()
  const stop = () => resolve()
  const fail = () => resolve(new UserError('WhatsApp se ha desconectado. Comprueba los dispositivos vinculados.'))
  const seen = new Set()
  const handle = receiver(config, db, discover ? jid => {
    if (seen.has(jid)) return
    seen.add(jid)
    console.log('Chat detectado:', jid)
  } : null)
  let timer, socket, uploading, saving = Promise.resolve()
  const tick = () => {
    if (uploading) return
    uploading = sync(db, config).catch(e => {
      console.error(e instanceof UserError ? e.message : 'Error de Drive. Los cambios siguen pendientes.')
    }).finally(() => { uploading = undefined })
  }
  try {
    check(discover || session.state.creds.me?.id, 'Vincula primero el teléfono con ./wa discover.')
    socket = makeWASocket({
      ...socketOptions(session.state),
      reconnect(context) {
        const delay = defaultReconnectPolicy(context)
        if (delay === false) fail()
        return delay
      }
    })
    socket.ev.on('creds.update', () => {
      saving = saving.then(() => session.saveCreds()).catch(fail)
    })
    socket.ev.on('messages.upsert', batch => {
      try { handle(batch) }
      catch { resolve(new UserError('Error al archivar mensajes. Comprueba SQLite y el espacio disponible.')) }
    })
    socket.ev.on('connection.update', ({ qr, connection }) => {
      if (qr) {
        if (!discover) return fail()
        QRCode.toString(qr, { type:'terminal', small:true }).then(code => console.log(code)).catch(fail)
      }
      if (connection === 'open') console.log(discover
        ? 'Vinculado. Genera actividad en el chat deseado. Pulsa Ctrl+C al terminar.'
        : 'WhatsApp conectado. Captura de texto activa.')
      if (connection === 'close') console.log('Conexión cerrada.')
    })
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    if (!discover && config.driveEnabled) {
      tick()
      timer = setInterval(tick, config.syncMinutes * 60000)
    }
    socket.connect().catch(fail)
    const error = await promise
    if (error) throw error
  } finally {
    clearInterval(timer)
    await socket?.destroy()
    await saving
    await uploading
    session.close()
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}
