import test from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { createHmac, randomBytes } from 'node:crypto'
import pg from 'pg'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createArchive } from '../src/production/archive.js'

test('Archivo PostgreSQL con roles de cuenta, borrado, caducidad y las siete herramientas MCP', {
  skip: process.env.WA_PG_ARCHIVE_TEST !== 'temporary-container'
}, async t => {
  // Ejecutar únicamente con un PostgreSQL efímero y una base vacía.
  const admin = new pg.Pool({ database: 'postgres', user: 'postgres', max: 1 })
  t.after(() => admin.end())
  await admin.query("CREATE ROLE wa_app LOGIN PASSWORD 'temporary-test-app'")
  const migrations = new URL('../db/postgres/', import.meta.url)
  for (const migration of (await readdir(migrations)).filter(name => /^\d{3}_.*\.sql$/.test(name)).sort()) {
    await admin.query(await readFile(new URL(migration, migrations), 'utf8'))
  }

  const pool = new pg.Pool({ database: 'postgres', user: 'wa_app', password: 'temporary-test-app', max: 2 })
  const secret = randomBytes(32).toString('base64url')
  const archive = createArchive(pool, secret)
  t.after(async () => { await archive.close(); await pool.end() })
  const [alicia, invitada, repeated] = await Promise.all([
    archive.provision('alicia'), archive.provision('invitada'), archive.provision('alicia')
  ])
  assert.equal(alicia, repeated)
  assert.notEqual(alicia, invitada)
  await assert.rejects(pool.query('SELECT body FROM wa.messages'), { code: '42501' })
  await assert.rejects(pool.query('SELECT * FROM wa.principals'), { code: '42501' })

  const now = Math.floor(Date.now() / 1000)
  const localDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Dublin' })
  const dateRange = { from: localDay.format(new Date((now - 180) * 1000)), to: localDay.format(new Date(now * 1000)) }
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

  async function connect(profile, readerArchive = archive, coverage) {
    const server = await readerArchive.tools(profile, coverage)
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
  const [ours, theirs] = await Promise.all(['alicia', 'invitada'].map(profile => connect(profile)))
  assert.equal((await ours.listTools()).tools.length, 7)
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

  await t.test('Lectura en bloque por fecha, tipo y nombre sin mezclar homónimos', async () => {
    const all = await call(ours, 'get_digest', dateRange)
    assert.equal(all.count, 3)
    assert.equal(all.results.length, 2)
    assert.equal(all.next_cursor, null)
    const only = await call(ours, 'get_digest', {...dateRange, name:'equípo'})
    assert.equal(only.count, 2)
    const [chat] = only.results
    assert.equal(chat.chat, group.chat)
    assert.equal(chat.is_group, true)
    const long = chat.days[first.day].find(m => m[3]?.id === first.id)
    assert.equal(long[3].deleted,true)
    assert.equal(long[3].next_start,1600)
    assert.equal(long[2],first.text)
    assert.equal(chat.authors[long[1]].author_id,first.author_id)
    assert.equal((await call(ours,'get_digest',{kind:'direct',...dateRange})).count,1)
    assert.equal((await call(ours,'get_digest',{period:'last_7_days'})).count,4)
    for (const args of [{from:dateRange.from}, {period:'today',...dateRange}, {name:'desconocido'}, {name:'Equipo',chat:group.chat}, {contact:'Equipo'}])
      assert.ok((await ours.callTool({name:'get_digest',arguments:args})).isError)
    const profile='digest'
    await archive.provision(profile)
    const client=await connect(profile)
    for (const chatId of ['uno','dos']) {
      await archive.ingest(profile,{...base,chatId,chatName:'Álex',sender:chatId,isGroup:false,text:'ejemplo'})
    }
    const ambiguous=await call(client,'get_digest',{name:'alex'})
    assert.equal(ambiguous.choices.length,2)
    assert.equal(ambiguous.results,undefined)
    assert.equal((await call(client,'get_digest',{...dateRange,chat:ambiguous.choices[0].chat})).count,1)
  })

  await t.test('Páginas compactas limitadas por bytes, cursor estable y aislado por perfil y filtros', async () => {
    const profile='digest-pages'
    await archive.provision(profile)
    const client=await connect(profile)
    const messages=[]
    for(let i=0;i<32;i++) {
      const text='☕'.repeat(1100)+i
      messages.push(text)
      await archive.ingest(profile,{...base,id:'row'+i,sentAt:now-50+i,text,sender:i%2?null:'888@lid'})
    }
    const initial=await call(client,'get_digest',dateRange)
    assert.ok(initial.count>0 && initial.count<messages.length)
    const change={...dateRange,cursor:initial.next_cursor}
    assert.ok((await client.callTool({name:'get_digest',arguments:{...change,kind:'group'}})).isError)
    assert.ok((await theirs.callTool({name:'get_digest',arguments:change})).isError)
    await archive.ingest(profile,{...base,id:'late',text:'Posterior'})
    const seen=[]
    let page=initial
    while(true) {
      assert.ok(Buffer.byteLength(JSON.stringify(page.results))<=24576)
      const [chat]=page.results
      for(const [time,author,text] of Object.values(chat.days).flat()) {
        assert.match(time,/^\d{2}:\d{2}:\d{2}$/)
        assert.equal(chat.authors[author].from_me,Boolean(seen.length%2))
        seen.push(text)
      }
      if (!page.next_cursor) break
      assert.ok(seen.length<messages.length)
      page=await call(client,'get_digest',{...dateRange,cursor:page.next_cursor})
    }
    assert.deepEqual(seen,messages)
  })

  await t.test('Los nombres de agenda prevalecen por titular, también antes de la equivalencia y tras reiniciar', async () => {
    const a = 'agenda-a', b = 'agenda-b'
    const account = await archive.provision(a)
    await archive.provision(b)
    const lid = '555@lid', pn = '44222@s.whatsapp.net'
    const msg = { kind: 'message', chatId: lid, id: 'm1', sentAt: now - 60, text: 'hola', sender: lid, chatName: 'Perfil' }
    for (const profile of [a, b]) await archive.ingest(profile, msg)
    const names = { kind: 'names', entries: [{ id: lid, name: 'Mamá' }, { id: '556@lid', name: 'Sin chat' }] }
    assert.equal(await archive.ingest(a, names), 1)
    assert.equal(await archive.ingest(a, names), 0)
    assert.equal((await admin.query('SELECT count(*)::int AS n FROM wa.contact_names WHERE account_id=$1', [account])).rows[0].n, 1)
    await archive.ingest(a, { kind: 'mapping', lid, pn })
    const fresh = createArchive(pool, secret)
    t.after(() => fresh.close())
    await fresh.ingest(a, { ...msg, id: 'm2', chatId: pn, sender: pn, chatName: 'Nuevo perfil', sentAt: now })
    await fresh.ingest(a, { ...msg, id: 'm3', sender: null, sentAt: now - 30 })
    const client = await connect(a, fresh)
    const [chat] = (await call(client, 'list_chats', {})).results
    assert.equal(chat.saved_contact, true)
    assert.equal(chat.chat_name, 'Mamá')
    const messages = (await call(client, 'get_messages', { ...dateRange, chat: chat.chat })).results
    assert.deepEqual(messages.map(m => m.author), ['Mamá','Yo','Mamá'])
    assert.equal(messages[1].from_me, true)
    assert.equal((await call(client, 'get_pending_replies', {})).results[0].author,'Mamá')
    assert.equal((await call(await connect(b), 'list_chats', {})).results[0].chat_name, 'Perfil')
    await fresh.ingest(a, { ...msg, id: 'm4', savedName: 'María' })
    assert.equal((await call(client, 'get_message_part', { chat: chat.chat, id: messages[0].id })).author,'María')
    assert.equal(await fresh.ingest(a, {kind:'names',entries:[{id:pn,name:'Yo'}]}), 1)
    assert.equal((await call(client, 'get_message_part', { chat: chat.chat, id: messages[0].id })).from_me, false)
  })

  await t.test('Exclusiones por titular en todas las herramientas, identidades tardías y nuevas entregas', async () => {
    const profile = 'exclusiones'
    await archive.provision(profile)
    const { rows: [{ id: owner }] } = await admin.query(`INSERT INTO wa_identity.users(email,password_hash)
      VALUES ('panel@example.test','fake') RETURNING id`)
    await admin.query("INSERT INTO wa_control.links(profile,owner_id,label) VALUES ($1,$2,'Control')",[profile,owner])
    const list = async (id=owner) => (await pool.query('SELECT wa.access_list($1,$2) AS result',[profile,id])).rows[0].result
    const change = async (version,allow,hide,id=owner) => (await pool.query(
      'SELECT wa.change_access($1,$2,$3,$4,$5) AS ok',[profile,id,version,allow,hide])).rows[0].ok
    const lid='555@lid', pn='44222@s.whatsapp.net'
    const incoming = { ...base, sender:lid, text:'privado', savedName:'Familiar' }
    await archive.ingest(profile,incoming)
    await archive.ingest(profile,{ ...base, sender:'888@lid', id:'otro', text:'permitido', sentAt:now-10 })
    const direct = { ...incoming, chatId:lid, isGroup:false, chatName:'Otro nombre', id:'directo' }
    await archive.ingest(profile,direct)
    await archive.ingest(profile,{ ...direct, id:'propio', sender:null, text:'respuesta privada' })
    const client=await connect(profile)
    const before=await list()
    const person=before.entries.find(e=>e.label==='Familiar')
    const group=before.entries.find(e=>e.category==='group')
    assert.ok(before.entries.every(e=>e.allowed))
    const page=await call(client,'list_chats',{limit:1})
    const old=(await call(client,'search_messages',{...dateRange,query:'privado'})).results
    assert.equal(old.length,2)
    const wrong='dddddddd-1111-2222-3333-444444444444'
    assert.equal(await list(wrong),null)
    assert.equal(await change(before.version,[],[person.alias],wrong),false)
    assert.equal(await change(before.version,[],['inventado']),false)
    assert.equal(await change(before.version,[],[person.alias]),true)
    assert.equal(await change(before.version,[person.alias],[]),false)
    await archive.ingest(profile,{kind:'mapping',lid,pn})
    await archive.ingest(profile,{...direct,chatId:pn,sender:pn,id:'nuevo'})
    await archive.ingest(profile,{...incoming,id:'posterior'})
    assert.equal((await call(client,'get_status',{})).authorized_chats,1)
    const digest=await call(client,'get_digest',dateRange)
    assert.equal(digest.count,1)
    assert.doesNotMatch(JSON.stringify(digest),/Familiar|privad/)
    assert.ok((await client.callTool({name:'get_digest',arguments:{name:'Familiar'}})).isError)
    assert.equal((await call(client,'list_chats',{})).results[0].messages,1)
    assert.deepEqual((await call(client,'search_messages',{...dateRange,query:'privad'})).results,[])
    assert.deepEqual((await call(client,'get_messages',{...dateRange,chat:group.alias})).results.map(r=>r.text),['permitido'])
    assert.deepEqual((await call(client,'get_pending_replies',{include_groups:true})).results.map(r=>r.text),['permitido'])
    for(const {chat,id} of old)
      assert.ok((await client.callTool({name:'get_message_part',arguments:{chat,id}})).isError)
    assert.ok((await client.callTool({name:'get_messages',arguments:{...dateRange,chat:person.alias}})).isError)
    assert.ok((await client.callTool({name:'list_chats',arguments:{cursor:page.next_cursor}})).isError)
    const after=await list()
    const blocked=after.entries.find(e=>!e.allowed)
    assert.notEqual(blocked.alias,person.alias)
    assert.equal(await change(after.version,[blocked.alias],[group.alias]),true)
    assert.equal((await call(client,'list_chats',{})).results[0].messages,3)
    assert.equal((await call(client,'search_messages',{...dateRange,query:'privado'})).results.length,2)
    assert.equal(await change((await list()).version,[group.alias],[]),true)
    assert.equal((await call(client,'search_messages',{...dateRange,query:'privado'})).results.length,4)
    await admin.query('DELETE FROM wa_control.links WHERE profile=$1',[profile])
    await admin.query('DELETE FROM wa_identity.users WHERE id=$1',[owner])
  })

  await t.test('La equivalencia reconcilia chats, autores y borrados de cada titular tras reiniciar', async () => {
    const [accountA, accountB] = await Promise.all(['alias-a','alias-b'].map(profile => archive.provision(profile)))
    const lid = '12345@lid'
    const pn = '447911111111@s.whatsapp.net'
    const mapping = { kind: 'mapping', lid, pn }
    const event = { kind: 'message', isGroup: false, chatId: lid, sender: lid, id: 'mismo',
      text: 'Conversación sintética', sentAt: now - 60 }
    const revoke = { ...event, kind: 'delete', chatId: pn, sentAt: now }
    await archive.ingest('alias-a', event)
    await archive.ingest('alias-a', revoke)
    await archive.ingest('alias-a', { ...event, chatId: 'grupo-autores', id: 'autor', isGroup: true })
    assert.deepEqual(await archive.summary('alias-a'), { messages: 2, chats: 3 })
    assert.equal(await archive.ingest('alias-a', mapping), true)
    assert.equal(await archive.ingest('alias-a', { ...mapping, pn: '447911111112@s.whatsapp.net' }), false)
    assert.equal(await archive.ingest('alias-b', revoke), true)
    assert.deepEqual(await archive.summary('alias-b'), { messages: 0, chats: 1 })

    const restarted = createArchive(pool, secret)
    t.after(() => restarted.close())
    await restarted.ingest('alias-a', { ...event, chatId: 'grupo-autores', sender: pn, id: 'nuevo-autor', isGroup: true })
    await restarted.ingest('alias-a', { ...event, id: 'posterior' })
    await restarted.ingest('alias-a', { ...revoke, id: 'posterior' })
    await restarted.ingest('alias-b', mapping)
    await restarted.ingest('alias-b', { ...event, text: 'Contenido del segundo titular' })
    assert.deepEqual(await restarted.summary('alias-a'), { messages: 4, chats: 2 })
    assert.deepEqual(await restarted.summary('alias-b'), { messages: 1, chats: 1 })

    const { rows } = await admin.query(`
      SELECT account_id,body,deleted,author FROM wa.messages
      WHERE account_id=ANY($1::uuid[]) ORDER BY body
    `, [[accountA, accountB]])
    assert.equal(rows.length, 5)
    const fromA = rows.filter(row => row.account_id === accountA)
    assert.equal(fromA.filter(row => row.deleted && row.body === event.text).length, 2)
    assert.equal(new Set(fromA.filter(row => !row.deleted).map(row => row.author)).size, 1)
    assert.deepEqual(rows.filter(row => row.account_id === accountB).map(row => [row.body, row.deleted]),
      [['Contenido del segundo titular', true]])

    const legacy = await restarted.provision('alias-legacy')
    const oldMac = (...parts) => createHmac('sha256', secret).update(JSON.stringify(parts)).digest('base64url')
    const oldAlias = 'chat-' + oldMac('chat', 'alias-legacy', lid).toLowerCase().replaceAll('_', '-')
    const oldKey = oldMac('message', 'alias-legacy', lid, event.id)
    await admin.query(`
      WITH chat AS (
        INSERT INTO wa.chats (account_id,alias,is_group,capture_enabled,mcp_enabled)
        VALUES ($1,$2,false,true,true) RETURNING id
      )
      INSERT INTO wa.messages (account_id,chat_id,message_key,sent_at,author,body)
      SELECT $1,id,$3,to_timestamp($4),'Contacto-antiguo','Texto de la versión 0.4.0' FROM chat
    `, [legacy, oldAlias, oldKey, event.sentAt])
    const oldPhoneAlias = 'chat-' + oldMac('chat', 'alias-legacy', pn).toLowerCase().replaceAll('_', '-')
    await admin.query(`
      WITH chat AS (
        INSERT INTO wa.chats (account_id,alias,is_group,capture_enabled,mcp_enabled)
        VALUES ($1,$2,false,true,true) RETURNING id
      )
      INSERT INTO wa.messages (account_id,chat_id,message_key,sent_at,author,body,deleted,deleted_revision)
      SELECT $1,id,$3,now(),'Yo','',true,0 FROM chat
    `, [legacy, oldPhoneAlias, oldMac('message', 'alias-legacy', pn, event.id)])
    const legacyClient = await connect('alias-legacy', restarted)
    const beforeMerge = await call(legacyClient, 'list_chats', {limit:1})
    await restarted.ingest('alias-legacy', mapping)
    const obsolete = await legacyClient.callTool({name:'list_chats',arguments:{cursor:beforeMerge.next_cursor}})
    assert.equal(obsolete.isError,true)
    assert.equal((await call(legacyClient,'get_status',{})).coverage.unresolved_deletions,true)
    await restarted.ingest('alias-legacy', revoke)
    assert.equal((await call(legacyClient,'get_status',{})).coverage?.unresolved_deletions,undefined)
    const oldResult = await call(legacyClient, 'get_message_part', { chat: oldAlias, id: oldKey })
    assert.equal(oldResult.text, 'Texto de la versión 0.4.0')
    assert.equal(oldResult.deleted, true)
    assert.deepEqual(await restarted.summary('alias-legacy'), { messages: 1, chats: 1 })
  })

  await t.test('Los cursores conservan el orden y su frontera con historia nueva', async () => {
    await archive.provision('cursor-a')
    const coverage = { incomplete: true }
    const client = await connect('cursor-a', archive, coverage)
    const firstItem = { kind: 'message', chatId: 'a', sender: 'a', sentAt: now - 90, id: 'uno', text: 'cursor uno' }
    await archive.ingest('cursor-a', firstItem)
    await archive.ingest('cursor-a', { ...firstItem, sentAt: now - 60, id: 'dos', text: 'cursor dos' })
    await archive.ingest('cursor-a', { ...firstItem, sentAt: now - 30, chatId: 'b', sender: 'b', text: 'cursor tres' })
    const chatsStart = await call(client, 'list_chats', { limit: 1 })
    const pendingStart = await call(client, 'get_pending_replies', { limit: 1 })
    const searches = { ...dateRange, query: 'cursor', limit: 1 }
    const searchStart = await call(client, 'search_messages', searches)
    const messages = { ...dateRange, chat: searchStart.results[0].chat, limit: 1 }
    const messageStart = await call(client, 'get_messages', messages)
    assert.deepEqual(searchStart.coverage, coverage)
    assert.deepEqual((await call(client, 'get_status', {})).coverage, coverage)
    assert.equal(searchStart.next_offset, 1)
    assert.equal(searchStart.results[0].text, 'cursor uno')
    assert.equal(chatsStart.results[0].chat, pendingStart.results[0].chat)

    await archive.ingest('cursor-a', { ...firstItem, sentAt: now, id: 'nueva', text: 'cursor reciente' })
    await archive.ingest('cursor-a', { ...firstItem, sentAt: now - 100, id: 'historial', text: 'cursor histórico' })
    await archive.ingest('cursor-a', { ...firstItem, sentAt: now, chatId: 'c', id: 'extra', text: 'cursor extra' })
    const chatsEnd = await call(client, 'list_chats', { cursor: chatsStart.next_cursor })
    assert.equal(chatsEnd.results.length, 1)
    assert.equal(chatsEnd.results[0].messages, 2)
    assert.equal(chatsEnd.results[0].chat, messages.chat)
    const pendingEnd = await call(client, 'get_pending_replies', { cursor: pendingStart.next_cursor })
    assert.deepEqual(pendingEnd.results.map(item => item.text), ['cursor dos'])
    const messageEnd = await call(client, 'get_messages', { ...messages, cursor: messageStart.next_cursor })
    assert.deepEqual(messageEnd.results.map(item => item.text), ['cursor dos'])
    const searchEnd = await call(client, 'search_messages', { ...searches, limit: 50, cursor: searchStart.next_cursor })
    assert.deepEqual(searchEnd.results.map(item => item.text), ['cursor dos', 'cursor tres'])
    assert.equal(searchEnd.next_cursor, null)
    const crossed = await theirs.callTool({ name: 'search_messages', arguments: { ...searches, cursor: searchStart.next_cursor } })
    assert.equal(crossed.isError, true)
    const changed = await client.callTool({ name: 'search_messages',
      arguments: { ...searches, query: 'otro', cursor: searchStart.next_cursor } })
    assert.equal(changed.isError, true)
  })

  await t.test('Panel y archivo comparten la retención tras rollback y cambios concurrentes', async () => {
    await admin.query(`
      WITH holder AS (
        INSERT INTO wa_identity.users (email,google_subject) VALUES ('titular@example.test','synthetic-holder') RETURNING id
      )
      INSERT INTO wa_control.links (profile,owner_id,label) SELECT 'alicia',id,'Titular' FROM holder
    `)
    const readDays = async db => (await db.query(`
      SELECT a.retention_days,l.retention FROM wa.archive_info('alicia') a JOIN wa_control.links l ON l.profile='alicia'
    `)).rows[0]
    const transaction = await pool.connect()
    try {
      await transaction.query('BEGIN')
      await transaction.query("SELECT wa.archive_retention('alicia',7)")
      assert.deepEqual(await readDays(transaction), { retention_days: 7, retention: 7 })
      assert.deepEqual(await readDays(pool), { retention_days: 90, retention: 90 })
      await transaction.query('ROLLBACK')
      assert.deepEqual(await readDays(pool), { retention_days: 90, retention: 90 })

      await transaction.query('BEGIN')
      await transaction.query("SELECT wa.archive_retention('alicia',5)")
      const competing = archive.setRetention('alicia', 2)
      await transaction.query('COMMIT')
      await competing
      assert.deepEqual(await readDays(pool), { retention_days: 2, retention: 2 })
    } finally {
      await transaction.query('ROLLBACK').catch(() => {})
      transaction.release()
    }
  })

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
