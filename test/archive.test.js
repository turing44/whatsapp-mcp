import test from 'node:test'
import assert from 'node:assert/strict'
import { openArchive, parseExport, receiver, validate } from '../src/archive.js'
import { makeWASocket, useSqliteAuthState } from 'baileys'
import { socketOptions } from '../src/whatsapp.js'

const jid = '111@g.us'
const config = { timeZone:'Europe/Dublin', driveEnabled:false, syncMinutes:5,
  chats:{ ocio:{ jid, drive:false } } }
const message = {
  key:{ id:'uno', remoteJid:jid, participant:'123@lid' },
  messageTimestamp:Date.parse('2026-07-14T23:15:00Z') / 1000, message:{ conversation:'hola' }
}
test('Configuración estricta, sin rutas ni JID repetido', () => {
  assert.equal(validate(config),config)
  for (const chats of [{ '../a':{ drive:true } }, { a:{ jid, drive:'false' } },
    { a:{ jid, drive:false }, b:{ jid, drive:true } }]) {
    assert.throws(() => validate({ ...config,chats }))
  }
})
test('Importación Android e iOS, alias, avisos, saltos y mensajes iguales en un minuto', () => {
  const db = openArchive()
  const rows = parseExport('3/5/26, 9:02 - Ana: Uno\r\nDos\r\n3/5/26, 9:03 - aviso del sistema\n' +
    '[03/05/2026, 09:04:01] Bob: hola\n[03/05/2026, 09:04:01] Bob: hola\n', 'Bob')
  assert.equal(db.add('ocio',rows),3)
  assert.equal(db.add('ocio',rows),0)
  const out = db.render('ocio','2026-05-03')
  assert.ok(out.includes('Uno\\nDos'))
  assert.doesNotMatch(out,/Ana|Bob|aviso/)
  assert.equal(out.match(/Yo "hola"/g).length,2)
  db.close()
})
test('Rechaza exportaciones incompatibles', () => {
  for (const txt of ['texto suelto','31/02/26, 10:00 - Ana: mensaje','1/2/26, 10:00 PM - Bob: texto']) {
    assert.throws(() => parseExport(txt))
  }
})
test('Captura selectiva, deduplicación, autor y horario de verano', () => {
  const db = openArchive()
  const receive = receiver(config,db)
  const extra = (id,content,remoteJid=jid) => ({
    ...message,key:{ ...message.key,id,remoteJid },message:content
  })
  receive({ type:'append',messages:[message] })
  assert.equal(db.days().length,0)
  receive({ type:'notify',messages:[message, message,
    extra('b',{ conversation:'privado' }, '222@lid'),
    extra('c',{ imageMessage:{ caption:'foto' } }),
    extra('d',{ ephemeralMessage:{ message:{ conversation:'secreto' } } }),
    extra('e',{ extendedTextMessage:{ text:'temporal', contextInfo:{ expiration:3600 } } }),
    { ...message,key:{ id:'f',remoteJid:jid,fromMe:true },message:{ extendedTextMessage:{ text:'respuesta' } } }
  ] })
  const out = db.render('ocio','2026-07-15')
  assert.match(out,/2 mensajes/)
  assert.match(out,/00:15:00/)
  assert.match(out,/Yo "respuesta"/)
  assert.doesNotMatch(out,/privado|foto|temporal|secreto|123@lid/)
  db.close()
})
test('Descubrimiento solo entrega el identificador, sin archivar mensajes', () => {
  const ids = []
  receiver(config,null,id => ids.push(id))({ type:'notify', messages:[message] })
  assert.deepEqual(ids,[jid])
})
test('La biblioteca QR arranca con SQLite sin abrir conexión', async () => {
  const session = await useSqliteAuthState({ dbPath:':memory:',driver:'node:sqlite' })
  const socket = makeWASocket(socketOptions(session.state))
  assert.equal(socket.status,'idle')
  await session.saveCreds()
  await socket.destroy()
  session.close()
})
