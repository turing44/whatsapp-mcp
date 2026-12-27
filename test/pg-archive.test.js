import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createArchive } from '../src/production/archive.js'

test('Archivo PostgreSQL con roles de cuenta, borrado, caducidad y las seis herramientas MCP', {
  skip: process.env.WA_PG_ARCHIVE_TEST !== 'temporary-container'
}, async t => {
  // Ejecutar únicamente con un PostgreSQL efímero y una base vacía.
  const admin = new pg.Pool({ database: 'postgres', user: 'postgres', max: 1 })
  t.after(() => admin.end())
  await admin.query("CREATE ROLE wa_app LOGIN PASSWORD 'temporary-test-app'")
  for (const migration of ['001_archive.sql', '002_archive.sql']) {
    await admin.query(await readFile(new URL('../db/postgres/' + migration, import.meta.url), 'utf8'))
  }

  const pool = new pg.Pool({ database: 'postgres', user: 'wa_app', password: 'temporary-test-app', max: 2 })
  const archive = createArchive(pool, randomBytes(32).toString('base64url'))
  t.after(async () => { await archive.close(); await pool.end() })
  const [alicia, invitada, repeated] = await Promise.all([
    archive.provision('alicia'), archive.provision('invitada'), archive.provision('alicia')
  ])
  assert.equal(alicia, repeated)
  assert.notEqual(alicia, invitada)
  await assert.rejects(pool.query('SELECT body FROM wa.messages'), { code: '42501' })
  await assert.rejects(pool.query('SELECT * FROM wa.principals'), { code: '42501' })

  const now = Math.floor(Date.now() / 1000)
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Dublin' }).format(new Date(now * 1000))
  const dateRange = { from: day, to: day }
  const base = { kind: 'message', chatId: 'grupo-equipo', id: 'primero', sentAt: now,
    sender: 'contacto', chatName: 'Equipo', isGroup: true, text: 'Canción ' + 'x'.repeat(1700) }
  assert.equal(await archive.ingest('alicia', base), true)
  assert.equal(await archive.ingest('alicia', base), false)
  assert.equal(await archive.ingest('invitada', { ...base, text: 'Texto privado de la invitada' }), true)
  assert.equal(await archive.ingest('alicia', { ...base, kind: 'delete' }), true)
  assert.equal(await archive.ingest('alicia', { ...base, kind: 'delete', id: 'antes' }), true)
  assert.equal(await archive.ingest('alicia', { ...base, id: 'antes', text: 'Llegó tarde' }), true)
  assert.equal(await archive.ingest('alicia', { ...base, id: 'antiguo', text: 'Antiguo', sentAt: now - 3 * 86400 }), true)
  assert.equal(await archive.ingest('alicia', { ...base, chatId: 'directo', id: 'pendiente', chatName: 'Contacto',
    isGroup: false, text: 'Respuesta pendiente' }), true)
  assert.deepEqual(await archive.summary('alicia'), { messages: 4, chats: 2 })
  assert.deepEqual(await archive.summary('invitada'), { messages: 1, chats: 1 })

  async function connect(profile) {
    const server = await archive.tools(profile)
    const client = new Client({ name: 'test-archive', version: '1' })
    const [left, right] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(left), client.connect(right)])
    t.after(async () => { await client.close(); await server.close() })
    return client
  }
  async function call(client, name, args) {
    const result = await client.callTool({ name, arguments: args })
    assert.equal(result.isError, undefined, result.content[0]?.text)
    return JSON.parse(result.content[0].text)
  }
  const [ours, theirs] = await Promise.all(['alicia', 'invitada'].map(connect))
  assert.equal((await ours.listTools()).tools.length, 6)
  assert.equal((await call(ours, 'get_status', {})).authorized_chats, 2)
  const { results: chats } = await call(ours, 'list_chats', {})
  const group = chats.find(row => row.is_group)
  assert.equal(group.chat_name, 'Equipo')
  assert.equal(group.messages, 3)
  const { results: [first] } = await call(ours, 'search_messages', { ...dateRange, query: 'CANCION' })
  assert.equal(first.chat, group.chat)
  assert.equal(first.deleted, true)
  assert.equal(first.truncated, 1)
  assert.equal((await call(ours, 'get_messages', { ...dateRange, chat: group.chat })).results.length, 2)
  const next = await call(ours, 'get_message_part', { chat: first.chat, id: first.id, start: 1600 })
  assert.equal(next.text, 'x'.repeat(108))
  assert.equal(next.next_start, null)
  assert.equal(next.deleted, true)
  const { results: [pending] } = await call(ours, 'get_pending_replies', {})
  assert.equal(pending.text, 'Respuesta pendiente')
  const { results: [other] } = await call(theirs, 'search_messages', { ...dateRange, query: 'privado' })
  assert.notEqual(other.chat, first.chat)
  const denied = await theirs.callTool({ name: 'get_message_part', arguments: { chat: first.chat, id: first.id } })
  assert.equal(denied.isError, true)

  await archive.setRetention('alicia', 1)
  assert.equal((await archive.summary('alicia')).messages, 3)
  assert.equal(await archive.prune(), 1)
  await archive.disable('alicia')
  assert.equal((await ours.callTool({ name: 'get_status', arguments: {} })).isError, true)
  await assert.rejects(archive.tools('alicia'), /Perfil no disponible/)
  assert.equal(await archive.provision('alicia'), alicia)
  assert.deepEqual(await archive.summary('alicia'), { messages: 0, chats: 0 })
  assert.equal((await call(theirs, 'get_status', {})).authorized_chats, 1)
})
