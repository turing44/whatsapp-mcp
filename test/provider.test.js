import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { DisconnectReason, WAProto, WAMessageStubType, useSqliteAuthState } from 'baileys'
import { createBaileysProvider } from '../src/providers/baileys.js'

const now = 1766851200000
const recent = Math.floor(now / 1000)
const phone = '447911123456'
const own = phone + '@s.whatsapp.net'
const group = '100-200@g.us'

function text(id, overrides = {}) {
  return {
    key: { remoteJid: group, participant: '98765:3@s.whatsapp.net', id },
    messageTimestamp: recent,
    message: { conversation: 'https://example.test ' + id },
    ...overrides
  }
}

async function setup(t, overrides = {}, startingCreds = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'wa-provider-'))
  const statuses = []
  const stored = []
  const verified = []
  const waits = []
  const creds = { ...startingCreds }
  let connected = 0
  let destroyed = 0
  let closed = 0
  let saved = 0
  let requested
  let config
  const ev = new EventEmitter()
  const provider = createBaileysProvider({
    directory,
    onStatus: state => statuses.push(state),
    onEvent: async event => stored.push(event),
    verifyOwner: async address => verified.push(address),
    ...overrides
  }, {
    now: () => now,
    wait: async delay => waits.push(delay),
    async openSession({ dbPath, driver }) {
      assert.equal(dbPath, join(directory, 'session.sqlite'))
      assert.equal(driver, 'node:sqlite')
      return {
        state: { creds },
        saveCreds: async () => { saved++ },
        close: () => { closed++ }
      }
    },
    makeSocket(options) {
      config = options
      return {
        ev,
        connect: async () => { connected++ },
        destroy: async () => { destroyed++; ev.removeAllListeners() },
        async requestPairingCode(number) {
          requested = number
          creds.me = { id: number + '@s.whatsapp.net' }
          creds.pairingCode = '0A1B2C3D'
          ev.emit('creds.update', creds)
          return creds.pairingCode
        }
      }
    }
  })
  t.after(async () => {
    await provider.stop()
    await rm(directory, { recursive: true, force: true })
  })
  return {
    provider, ev, creds, statuses, stored, verified, waits, directory,
    get config() { return config },
    get connected() { return connected },
    get destroyed() { return destroyed },
    get closed() { return closed },
    get saved() { return saved },
    get requested() { return requested },
    notify: messages => ev.emit('messages.upsert', { type: 'notify', messages }),
    confirm() {
      creds.account = { paired: true }
      creds.me = { id: phone + ':3@s.whatsapp.net' }
      ev.emit('creds.update', creds)
    },
    open: () => ev.emit('connection.update', { connection: 'open' })
  }
}

test('El código para el móvil espera al QR y la identidad provisional no se persiste ni se autoriza', async t => {
  const env = await setup(t)
  await Promise.all([env.provider.start(), env.provider.start()])
  assert.equal(env.connected, 1)
  assert.equal(env.config.autoConnect, false)
  assert.equal(env.config.syncFullHistory, false)
  assert.equal((await stat(join(env.directory, 'session.sqlite'))).mode & 0o777, 0o600)
  await assert.rejects(env.provider.requestPairingCode(phone), /QR/)
  env.ev.emit('connection.update', { qr: 'an-unpublished-qr' })
  assert.deepEqual(env.statuses.at(-1), { state: 'qr', qr: 'an-unpublished-qr' })
  await assert.rejects(env.provider.requestPairingCode('000000'), /prefijo internacional/)
  assert.equal(await env.provider.requestPairingCode('+44 7911 123-456'), '0A1B2C3D')
  assert.equal(env.requested, phone)
  env.notify([text('before')])
  await setImmediate()
  assert.equal(env.verified.length, 0)
  assert.equal(env.saved, 0)
  assert.equal(env.stored.length, 0)

  env.confirm()
  env.ev.emit('connection.update', { isNewLogin: true })
  assert.deepEqual(env.statuses.at(-1), { state: 'connecting' })
  env.open()
  env.notify([text('first')])
  await setImmediate()
  assert.deepEqual(env.verified, [own])
  assert.ok(env.saved > 0)
  assert.deepEqual(env.statuses.at(-1), { state: 'connected' })
  assert.deepEqual(env.stored.map(event => event.id), ['first'])
  await env.provider.stop()
  assert.equal(env.destroyed, 1)
  assert.equal(env.closed, 1)
  assert.deepEqual(env.statuses.at(-1), { state: 'disconnected' })
})

test('Un historial limitado conserva texto reciente, nombres, autores y borrados precisos', async t => {
  const env = await setup(t, { historyLimit: 2 })
  await env.provider.start()
  env.confirm()
  env.open()
  const type = WAProto.HistorySync.HistorySyncType
  assert.equal(env.config.shouldSyncHistoryMessage({ syncType: type.FULL }), false)
  assert.equal(env.config.shouldSyncHistoryMessage({ syncType: type.RECENT, fileLength: 17 * 1024 * 1024 }), false)
  assert.equal(env.config.shouldSyncHistoryMessage({ syncType: type.RECENT }), true)
  env.ev.emit('messaging-history.set', {
    chats: [{ id: group, name: 'Familia' }],
    messages: [
      text('too-old', { messageTimestamp: recent - 8 * 86400 }),
      text('below-limit', { messageTimestamp: recent - 180 }),
      text('history-2', { messageTimestamp: recent - 120 }),
      text('history-1', { messageTimestamp: recent - 60 })
    ]
  })
  env.ev.emit('messaging-history.set', { messages: [text('another')] })
  env.notify([
    text('view-once', { message: { viewOnceMessageV2: { message: { conversation: 'secreto' } } } }),
    text('group-status', { isGroupStatus: true }),
    text('story', { key: { remoteJid: 'status@broadcast', id: 'story' } }),
    text('media', { message: { imageMessage: { caption: 'foto' } } }),
    text('disappearing', { message: { extendedTextMessage: { text: 'temporal', contextInfo: { expiration: 86400 } } } }),
    text('bad-time', { messageTimestamp: 0 }),
    text('linked-device', { key: { remoteJid: group, id: 'linked-device', fromMe: true },
      message: { deviceSentMessage: { message: { extendedTextMessage: { text: 'Mensaje propio' } } } } })
  ])
  env.ev.emit('chats.update', [{ id: '12@lid', ephemeralExpiration: 86400 }])
  env.notify([
    text('disappearing-chat', { key: { remoteJid: '12@lid', id: 'disappearing-chat' } }),
    text('direct', { key: { remoteJid: '13@lid', remoteJidAlt: '447900111222@s.whatsapp.net', id: 'direct' }, pushName: 'Ana' })
  ])
  env.ev.emit('messages.update', [{ key: { remoteJid: '13@lid', id: 'direct' },
    update: { message: null, messageStubType: WAMessageStubType.REVOKE } }])
  env.ev.emit('messages.delete', { keys: [{ remoteJid: group, id: 'history-2' }] })
  env.ev.emit('messages.delete', { jid: group, all: true })
  await setImmediate()
  env.ev.emit('messages.upsert', { type: 'append', messages: [
    text('old-append', { messageTimestamp: recent - 60 }), text('after-link')
  ] })
  await setImmediate()

  assert.deepEqual(env.stored.map(event => event.id),
    ['history-2', 'history-1', 'linked-device', 'direct', 'direct', 'history-2', 'after-link'])
  assert.deepEqual(env.stored[0], {
    kind: 'message', chatId: group, id: 'history-2', isGroup: true, sentAt: recent - 120,
    sender: '98765@s.whatsapp.net', text: 'https://example.test history-2', chatName: 'Familia'
  })
  assert.equal(env.stored[2].sender, null)
  assert.equal(env.stored[3].chatName, 'Ana')
  assert.equal(env.stored[3].chatId, '447900111222@s.whatsapp.net')
  assert.deepEqual(env.stored[4], {
    kind: 'delete', chatId: '447900111222@s.whatsapp.net', id: 'direct', sentAt: recent, isGroup: false
  })
  assert.equal(env.stored[5].kind, 'delete')
})

test('La ingestión espera a verificar la cuenta y reintenta escrituras en orden', async t => {
  const gate = Promise.withResolvers()
  const attempted = []
  const env = await setup(t, {
    verifyOwner: () => gate.promise,
    async onEvent(event) {
      attempted.push(event.id)
      if (attempted.length === 1) throw new Error('simulated unavailable archive')
    }
  })
  await env.provider.start()
  env.confirm()
  env.open()
  env.notify([text('one'), text('two')])
  await setImmediate()
  assert.equal(env.saved, 0)
  assert.deepEqual(attempted, [])
  gate.resolve()
  await setImmediate()
  assert.deepEqual(attempted, ['one', 'one', 'two'])
  assert.deepEqual(env.waits, [250])
})

test('Una sesión de otra cuenta se rechaza sin conectar ni guardar cambios', async t => {
  const env = await setup(t, {
    async verifyOwner() { throw new Error('secret failure reason') }
  }, { me: { id: own }, account: { paired: true } })
  await assert.rejects(env.provider.start(), /No se pudo iniciar/)
  assert.equal(env.connected, 0)
  assert.equal(env.saved, 0)
  assert.equal(env.closed, 1)
  assert.deepEqual(env.statuses.at(-1), { state: 'error', reason: 'session-start-failed' })
})

test('La pérdida de red permite reconectar y un cierre de sesión detiene el adaptador', async t => {
  const env = await setup(t, {}, { me: { id: own }, account: { paired: true } })
  await env.provider.start()
  env.open()
  await setImmediate()
  env.ev.emit('connection.update', { connection: 'close' })
  assert.deepEqual(env.statuses.at(-1), { state: 'disconnected' })
  const policy = env.config.reconnect
  assert.ok(policy({ statusCode: DisconnectReason.connectionLost, initiatedBy: 'transport', attempt: 2 }) >= 2000)
  assert.equal(policy({ statusCode: DisconnectReason.loggedOut, initiatedBy: 'server', attempt: 1 }), false)
  env.open()
  await setImmediate()
  assert.deepEqual(env.verified, [own])
  assert.deepEqual(env.statuses.at(-1), { state: 'connected' })
  env.ev.emit('connection.update', {
    connection: 'close', lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } }
  })
  await setImmediate()
  assert.deepEqual(env.statuses.at(-1), { state: 'logged_out', reason: 'device-unlinked' })
  assert.equal(env.destroyed, 1)
  assert.equal(env.closed, 1)
})

test('SQLite recupera la identidad confirmada y descarta la del código incompleto', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wa-provider-'))
  const sessionLocation = { dbPath: join(directory, 'session.sqlite'), driver: 'node:sqlite' }
  let ev
  let creds
  const provider = createBaileysProvider({
    directory, onStatus() {}, async onEvent() {}, async verifyOwner(address) { assert.equal(address, own) }
  }, {
    makeSocket({ auth }) {
      ev = new EventEmitter()
      creds = auth.creds
      return {
        ev, async connect() {}, async destroy() { ev.removeAllListeners() },
        async requestPairingCode(number) {
          creds.me = { id: number + '@s.whatsapp.net' }
          creds.pairingCode = '0A1B2C3D'
          ev.emit('creds.update', creds)
          return creds.pairingCode
        }
      }
    }
  })
  t.after(async () => {
    await provider.stop()
    await rm(directory, { recursive: true, force: true })
  })
  await provider.start()
  ev.emit('connection.update', { qr: 'provisional-qr' })
  await provider.requestPairingCode(phone)
  await provider.stop()
  const initial = await useSqliteAuthState(sessionLocation)
  assert.equal(initial.state.creds.me, undefined)
  assert.equal(initial.state.creds.pairingCode, undefined)
  initial.close()

  await provider.start()
  creds.pairingCode = '0A1B2C3D'
  creds.account = { paired: true }
  creds.me = { id: own }
  ev.emit('creds.update', creds)
  ev.emit('connection.update', { connection: 'open' })
  await provider.stop()
  const linked = await useSqliteAuthState(sessionLocation)
  assert.equal(linked.state.creds.me.id, own)
  assert.equal(linked.state.creds.pairingCode, undefined)
  linked.close()
})
