import test from 'node:test'
import assert from 'node:assert/strict'
import { openArchive,parseExport } from '../src/archive.js'
import { sync } from '../src/drive.js'

function setup() {
  const db = openArchive()
  const config = { driveEnabled:true, chats:{ ocio:{ drive:true }, personal:{ drive:false } } }
  db.add('ocio',parseExport('01/01/26, 13:15 - A: visible'))
  db.add('personal',parseExport('01/01/26, 13:16 - B: privado'))
  const objects = new Map(), writes = []
  let sequence = 0
  async function request(url,opts={}) {
    const path = new URL(url).pathname
    if (path.endsWith('generateIds')) return { ids:[String(++sequence)] }
    const id = path.split('/').pop()
    if (!opts.method) return objects.get(id) || null
    writes.push(opts)
    if (opts.method === 'POST') {
      const info = JSON.parse(opts.type ? opts.body.split('\r\n')[3] : opts.body)
      assert.ok(!objects.has(info.id))
      objects.set(info.id,{ ...info,ownedByMe:true,shared:false })
    } else assert.ok(objects.has(id))
    return {}
  }
  return { db,config,request,writes,objects }
}

test('Bloqueo global, selección de chat, creación y actualización sin duplicar', async () => {
  const { db,config,request,writes,objects } = setup()
  await assert.rejects(sync(db,{ ...config,driveEnabled:false },request))
  assert.equal(writes.length,0)
  assert.equal(await sync(db,config,request),1)
  assert.equal(await sync(db,config,request),0)
  assert.equal(objects.size,2)
  assert.match(writes[1].body,/WA_ocio_2026-01-01.txt/)
  assert.match(writes[1].body,/visible/)
  assert.doesNotMatch(writes[1].body,/privado/)
  db.add('ocio',parseExport('01/01/26, 13:17 - A: siguiente'))
  await sync(db,config,request)
  assert.equal(writes.at(-1).method,'PATCH')
  assert.match(writes.at(-1).body,/siguiente/)
  assert.equal(objects.size,2)
  db.close()
})
test('Si se pierde la respuesta de creación se reutiliza el ID reservado', async () => {
  const { db,config,request,objects } = setup()
  await assert.rejects(sync(db,config,async (url,opts) => {
    const result = await request(url,opts)
    if (opts?.type) throw new Error('red')
    return result
  }),/red/)
  assert.equal(await sync(db,config,request),1)
  assert.equal(objects.size,2)
  db.close()
})
test('Rechaza carpetas o archivos compartidos y conserva los pendientes', async () => {
  const { db,config,request,objects,writes } = setup()
  await sync(db,config,request)
  db.add('ocio',parseExport('01/01/26, 15:00 - B: pendiente'))
  for (const dest of objects.values()) {
    dest.shared = true
    await assert.rejects(sync(db,config,request),/privado/)
    dest.shared = false
  }
  assert.equal(writes.length,2)
  assert.equal(await sync(db,config,request),1)
  db.close()
})
test('Los mensajes recibidos durante la transferencia siguen pendientes', async () => {
  const { db,config,request,writes } = setup()
  await sync(db,config,async (url,opts) => {
    if (opts?.type) db.add('ocio',parseExport('01/01/26, 16:00 - A: nuevo'))
    return request(url,opts)
  })
  assert.equal(await sync(db,config,request),1)
  assert.match(writes.at(-1).body,/nuevo/)
  db.close()
})
