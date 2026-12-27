import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID,randomBytes} from 'node:crypto'
import {mkdtemp,rm,writeFile,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {setImmediate} from 'node:timers/promises'
import {once} from 'node:events'
import pg from 'pg'
import {createBridge} from '../src/production/bridge.js'
import {createArchive} from '../src/production/archive.js'
import {productionApp,ingestHandler} from '../src/production/web.js'
import {coverageOf} from '../src/production/receiver.js'
import {createNotifier,maintainReceivers} from '../src/production/monitor.js'
import {openOutbox} from '../src/providers/outbox.js'
import {pairView} from '../src/production/views.js'

async function workdir(t) {
  const dir=await mkdtemp(tmpdir()+'/wa-outbox-')
  t.after(()=>rm(dir,{force:true,recursive:true}))
  return dir
}

test('La cola conserva el aviso de pérdida, verifica titular y marca cierres imprevistos',async t=>{
  const dir=await workdir(t)
  let clock=1000000
  const options={maxRows:1,now:()=>clock}
  let queue=openOutbox(dir,options)
  queue.start()
  assert.ok(queue.push('123',{id:1}))
  assert.equal(queue.push('123',{id:2}),false)
  queue.close()
  assert.equal((await stat(dir+'/outbox.sqlite')).mode&0o777,0o600)
  clock+=5000
  queue=openOutbox(dir,options)
  queue.start()
  assert.equal(queue.status().dropped,1)
  assert.equal(queue.status().gap_since,new Date(1000000).toISOString())
  assert.throws(()=>queue.next(['otro']))
  const first=queue.next(['123'])
  assert.deepEqual(first.event,{id:1})
  queue.confirm(first.id)
  assert.equal(queue.status().pending,0)
  assert.ok(queue.status().last_archived_at)
  queue.push('123',{id:3})
  clock+=86400000
  queue.prune()
  assert.equal(queue.status().dropped,2)
  assert.equal(queue.status().pending,0)
  queue.close()
  const second=openOutbox(dir,options)
  assert.equal(second.status().dropped,2)
  second.close()
})

test('Un reinicio descarta las credenciales sustituidas y rechaza confirmaciones obsoletas',async t=>{
  const root=await workdir(t)
  const sent=[],devices=[]
  const bridge=createBridge({root,deliver:async(action,profile,body)=>sent.push({action,profile,body}),
    factory:options=>{
      devices.push(options)
      return {async start(){options.onStatus({state:'qr',qr:'privado'})},async stop(){}}
    }})
  await bridge.handle('start','uno',{generation:0})
  const [old]=devices
  await old.verifyOwner('123@s.whatsapp.net')
  await writeFile(old.directory+'/session.sqlite','sintético')
  old.outbox.push('123@s.whatsapp.net',{id:'pendiente'})
  const result=await bridge.handle('reset','uno',{generation:1})
  assert.equal(result.coverage.pending,1)
  assert.equal(coverageOf(result).qr,undefined)
  await assert.rejects(stat(old.directory+'/session.sqlite'),{code:'ENOENT'})
  old.onStatus({state:'connected'})
  await assert.rejects(old.onEvent({}))
  await assert.rejects(bridge.handle('start','uno',{generation:0}))
  assert.equal(sent.filter(s=>s.action==='connected').length,0)
  assert.equal((await bridge.handle('status','uno')).state,'qr')
  await bridge.handle('stop','uno')
  const offline=await bridge.handle('status','uno')
  assert.equal(offline.state,'offline')
  assert.equal(offline.coverage.pending,1)
  await bridge.handle('start','uno',{generation:1})
  assert.equal(await bridge.close(),false)
})

test('Solicitar otro QR exige confirmar solo al sustituir un vínculo',()=>{
  const args={name:'Perfil',formFor:(_,body)=>body,back:'/',state:'logged_out'}
  assert.match(pairView({...args,linked:true}),/required name="confirm"/)
  assert.doesNotMatch(pairView({...args,linked:false}),/name="confirm"/)
})

test('Se agrupan avisos SMTP y se reintenta un minuto después de fallar',async()=>{
  let now=0,sent=0
  const delayed=Promise.withResolvers()
  const alerts=createNotifier(async names=>{
    assert.equal(names.length,2)
    if(++sent===1) return delayed.promise
  },{now:()=>now,onFailure:()=>{}})
  alerts.observe('base',true)
  alerts.observe('copias',true)
  assert.equal(alerts.dispatch(),undefined)
  now+=300000
  const first=alerts.dispatch()
  assert.equal(alerts.dispatch(),first)
  await setImmediate()
  assert.equal(sent,1)
  delayed.reject(Error('SMTP no disponible'))
  await first
  now+=60000
  await alerts.dispatch()
  assert.equal(sent,2)
  now+=60000
  await alerts.dispatch()
  assert.equal(sent,2)
})

test('El mantenimiento recupera errores transitorios sin abrir sesiones rechazadas',async()=>{
  const profiles=['offline','disconnected','error','logged_out','denied','qr']
  const rows=profiles.map(profile=>({profile,generation:4}))
  const retries=[]
  await maintainReceivers(rows,async(action,profile,data)=>{
    if(action==='start') {
      assert.equal(data.generation,4)
      retries.push(profile)
      return {state:'connected'}
    }
    if(profile==='denied') return {state:'error',reason:'session-rejected'}
    return {state:profile,reason:profile==='error'?'session-start-failed':'connection-closed'}
  },()=>{})
  assert.deepEqual(retries.sort(),['disconnected','error','offline'])
})

test('La sonda pública detecta una base no disponible y se recupera',async t=>{
  let ready=false
  const app=productionApp({origin:'https://test.invalid',identity:{router:(_req,_res,next)=>next()},
    pool:{async query(){if(!ready) throw Error('Sin conexión')}}})
  const server=app.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>server.close())
  const url='http://127.0.0.1:'+server.address().port+'/healthz'
  assert.equal((await fetch(url)).status,503)
  ready=true
  assert.deepEqual(await (await fetch(url)).json(),{ok:true})
})

const database=process.env.WA_IDENTITY_TEST_DATABASE
test('PostgreSQL bloquea eventos atrasados y vínculos cruzados de dos titulares', {skip:!database},async t=>{
  const host=new URL(database).searchParams.get('host')
  assert.match(host,/^\/tmp\/wa-storage[.][a-zA-Z0-9]{8}$/)
  const pool=new pg.Pool({host,port:5432,database:'postgres',user:'wa_app',password:'temporary-test-app',max:2})
  const secret=randomBytes(32).toString('hex')
  const archive=createArchive(pool,secret)
  t.after(async()=>{await archive.close();await pool.end()})
  const ingest=ingestHandler({pool,secret,archive})
  for(const name of ['holdera','holderb']){
    const user=await pool.query(`INSERT INTO wa_identity.users(email,password_hash)
      VALUES($1,'sintético') RETURNING id`,[name+'@example.invalid'])
    await pool.query(`INSERT INTO wa_control.links(profile,owner_id,label,consent_at,notice_version)
      VALUES($1,$2,'test',now(),1)`,[name,user.rows[0].id])
    await archive.provision(name)
  }
  const old={generation:0,receiver:randomUUID()}
  const next={generation:1,receiver:randomUUID()}
  const other={generation:0,receiver:randomUUID()}
  const jid='123@s.whatsapp.net',alternative='44@lid'
  await ingest('begin','holdera',old)
  await assert.rejects(ingest('connected','holdera',old))
  const pin=await ingest('owner','holdera',{...old,jid,alternative})
  await ingest('begin','holderb',other)
  await assert.rejects(ingest('owner','holderb',{...other,jid:alternative}))
  await pool.query("UPDATE wa_control.links SET generation=1,receiver_id=NULL WHERE profile='holdera'")
  await assert.rejects(ingest('connected','holdera',old))
  await assert.rejects(ingest('begin','holdera',old))
  await ingest('begin','holdera',next)
  await assert.rejects(ingest('owner','holdera',{...next,jid:'456@s.whatsapp.net'}))
  await assert.rejects(ingest('owner','holdera',{...next,jid:'456@s.whatsapp.net',alternative}))
  assert.deepEqual(await ingest('owner','holdera',{...next,jid:alternative}),pin)
  await ingest('connected','holdera',next)
  const event={kind:'message',id:'ack',text:'Ficticio',chatId:jid,sentAt:Math.floor(Date.now()/1000),sender:null}
  await assert.rejects(ingest('ingest','holdera',{...old,event}))
  await Promise.all([1,2].map(()=>ingest('ingest','holdera',{...next,event})))
  assert.deepEqual(await archive.summary('holdera'),{messages:1,chats:1})
  assert.deepEqual(await archive.summary('holderb'),{messages:0,chats:0})
  await archive.disable('holderb')
  await assert.rejects(ingest('begin','holderb',{...other,receiver:randomUUID()}))
  await pool.query("UPDATE wa_control.links SET enabled=false WHERE profile='holdera'")
  await assert.rejects(ingest('ingest','holdera',{...next,event}))

  await t.test('50 receptores simulados archivan en paralelo sin cruzar perfiles',async sub=>{
    const root=await workdir(sub)
    const fixtures=new Map()
    const bridge=createBridge({root,deliver:ingest,factory:options=>{
      fixtures.set(options.directory.split('/').at(-1),options)
      return {async start(){options.onStatus({state:'qr',qr:'ficticio'})},async stop(){}}
    }})
    sub.after(()=>bridge.close())
    const profiles=Array.from({length:50},(_,i)=>'load'+i)
    await pool.query(`
      WITH owners AS (
        INSERT INTO wa_identity.users(email,password_hash)
        SELECT p||'@example.invalid','sintético' FROM unnest($1::text[]) p
        RETURNING id,email
      )
      INSERT INTO wa_control.links(profile,owner_id,label,consent_at,notice_version)
        SELECT split_part(email,'@',1),id,'Prueba',now(),1 FROM owners`,[profiles])
    await Promise.all(profiles.map(profile=>archive.provision(profile)))
    await Promise.all(profiles.map(async(profile,index)=>{
      await bridge.handle('start',profile,{generation:0})
      const device=fixtures.get(profile)
      await device.verifyOwner('4488'+String(index).padStart(3,'0')+'@s.whatsapp.net')
      device.onStatus({state:'connected'})
      await device.onEvent({...event,text:'solo '+profile})
      assert.deepEqual(await archive.summary(profile),{messages:1,chats:1})
    }))
    assert.equal(fixtures.size,50)
    assert.equal(await bridge.close(),true)
    // Cerrar los escritores antes de abrir 50 lectores en el PostgreSQL de prueba.
    await archive.close()
    const {Client}=await import('@modelcontextprotocol/sdk/client/index.js')
    const {InMemoryTransport}=await import('@modelcontextprotocol/sdk/inMemory.js')
    const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Dublin'}).format(event.sentAt*1000)
    await Promise.all(profiles.map(async profile=>{
      const server=await archive.tools(profile)
      const client=new Client({name:'test-load',version:'1'})
      const [a,b]=InMemoryTransport.createLinkedPair()
      try {
        await Promise.all([server.connect(a),client.connect(b)])
        const result=await client.callTool({name:'search_messages',arguments:{query:'solo',from:today,to:today}})
        assert.deepEqual(JSON.parse(result.content[0].text).results.map(row=>row.text),['solo '+profile])
      } finally {await client.close();await server.close()}
    }))
  })
})

test('Una reconexión conserva el intervalo sin cobertura verificada al reabrir el perfil',async t=>{
  const dir=await workdir(t)
  let clock=1000000
  const queue=openOutbox(dir,{now:()=>clock})
  queue.start()
  queue.connected()
  clock+=1000
  queue.disconnected()
  clock+=60000
  queue.connected()
  queue.close()
  const restored=openOutbox(dir,{now:()=>clock})
  try {
    const coverage=coverageOf({state:'connected',coverage:restored.status()})
    assert.equal(coverage.incomplete,true)
    assert.deepEqual(coverage.interruptions,[{from:new Date(1001000).toISOString(),to:new Date(clock).toISOString()}])
  } finally {restored.close()}
})
