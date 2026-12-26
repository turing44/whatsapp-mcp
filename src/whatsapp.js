import { makeWASocket, useSqliteAuthState, defaultReconnectPolicy, DEFAULT_CONNECTION_CONFIG, jidNormalizedUser } from 'baileys'
import { rmSync,writeFileSync } from 'node:fs'
import QRCode from 'qrcode'
import { check, receiver, sha, UserError } from './archive.js'
import { sync } from './drive.js'

export function socketOptions(state) {
  return {
    auth: state, autoConnect: false, markOnlineOnConnect: false,
    logger: DEFAULT_CONNECTION_CONFIG.logger.child({}, { level:'silent' }),
    syncFullHistory: false, shouldSyncHistoryMessage: () => false,
    getMessage: async () => undefined
  }
}

export function bindPhone(db, identity) {
  const phone = jidNormalizedUser(identity)
  check(phone && /^\d+@(s\.whatsapp\.net|lid)$/.test(phone),'No se pudo identificar la cuenta vinculada.')
  const hash = sha(db.get('secret')+'|'+phone)
  const existing = db.get('whatsapp-owner')
  check(!existing || existing===hash,'Este archivo pertenece a otra cuenta de WhatsApp. Crea un perfil separado.')
  if (!existing) db.set('whatsapp-owner',hash)
}

export async function listen(config, db, discover) {
  if (discover) check(process.stdout.isTTY, 'El QR y los identificadores requieren una terminal privada.')
  else check(Object.values(config.chats).some(c => c.jid), 'Configura al menos un jid en private/config.json.')
  const relink = process.env.WA_RELINK === '1'
  if (relink) check(discover && process.env.WA_PROFILE && db.get('whatsapp-owner'),'Completa la primera vinculación antes de sustituir la sesión.')
  let confirmed = false
  const session = await useSqliteAuthState({ dbPath:process.env.WA_PROFILE ? '/session/session.sqlite' : 'private/session.sqlite', driver:'node:sqlite' })
  const { promise, resolve } = Promise.withResolvers()
  const stop = () => resolve()
  const fail = () => resolve(new UserError('WhatsApp se ha desconectado. Comprueba los dispositivos vinculados.'))
  const seen = new Set()
  const verifyOwner = () => bindPhone(db,session.state.creds.me?.id)
  const status = connected => {
    if (!process.env.WA_PROFILE || discover) return
    if (connected) writeFileSync('/tmp/connected','1',{mode:0o600})
    else rmSync('/tmp/connected',{force:true})
  }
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
    if (session.state.creds.me?.id) verifyOwner()
    socket = makeWASocket({
      ...socketOptions(session.state),
      reconnect(context) {
        const delay = defaultReconnectPolicy(context)
        if (delay === false) fail()
        return delay
      }
    })
    socket.ev.on('creds.update', () => {
      try {
        if (session.state.creds.me?.id) verifyOwner()
        saving = saving.then(() => session.saveCreds()).catch(fail)
      } catch (e) { resolve(e) }
    })
    socket.ev.on('messages.upsert', batch => {
      try { verifyOwner(); handle(batch) }
      catch (e) { resolve(e instanceof UserError ? e : new UserError('Error al archivar mensajes. Comprueba SQLite y el espacio disponible.')) }
    })
    socket.ev.on('connection.update', ({ qr, connection }) => {
      if (qr) {
        if (!discover) return fail()
        QRCode.toString(qr, { type:'terminal', small:true }).then(code => console.log(code)).catch(fail)
      }
      if (connection === 'open') {
        try { verifyOwner(); status(true) } catch (e) { return resolve(e) }
        confirmed = true
        console.log(discover
        ? 'Vinculado. Genera actividad en el chat deseado. Pulsa Ctrl+C al terminar.'
        : 'WhatsApp conectado. Captura de texto activa.')
      }
      if (connection === 'close') {
        status(false)
        console.log('Conexión cerrada.')
      }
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
    if (relink && confirmed) {
      verifyOwner()
      await saving
      await session.saveCreds()
    }
  } finally {
    clearInterval(timer)
    await socket?.destroy()
    await saving
    await uploading
    session.close()
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
  if (relink && confirmed) writeFileSync('/session/confirmed','1',{mode:0o600})
}
