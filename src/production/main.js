import pg from 'pg'
import {readFileSync} from 'node:fs'
import {once} from 'node:events'
import {createInterface} from 'node:readline/promises'
import {createNotifier,maintainReceivers,smtpDelivery} from './monitor.js'
import {createIdentity} from './identity.js'
import {createArchive} from './archive.js'
import {productionApp,ingestHandler} from './web.js'
import {client,serveSocket} from './ipc.js'
import {render} from './views.js'

const cmd=process.argv[2]
async function start() {
  process.umask(0o077)
  if(cmd==='bridge') return (await import('./bridge.js')).runBridge()
  const file=name=>readFileSync('/config/'+name,'utf8').trim()
  const settings=JSON.parse(file('settings.json'))
  const {origin,callbacks=[],smtp}=settings
  if(!/^https:\/\/[a-z0-9.-]+$/.test(origin) || new URL(origin).origin!==origin) throw Error()
  const pool=new pg.Pool({host:'/run/postgresql',database:'postgres',user:'wa_app',password:file('password'),
    max:10,connectionTimeoutMillis:5000,statement_timeout:12000})
  pool.on('error',()=>console.error('Conexión de servicio interrumpida.'))
  const secret=file('secret')
  const identity=createIdentity({...settings,pool,secret,render})
  if(cmd==='invite') {
    try {
      if(!process.stdout.isTTY) throw Error()
      const input=createInterface({input:process.stdin,output:process.stdout})
      try {
        const email=process.argv[3] || await input.question('Correo de administrador: ')
        console.log('Abre este enlace privado para crear tu cuenta. Caduca en 48 horas.')
        console.log(await identity.invite(email,true))
      } finally { input.close() }
    } finally { await pool.end() }
    return
  }
  if(cmd!=='serve') throw Error()
  const archive=createArchive(pool,secret)
  const bridge=client('provider')
  const opts={origin,callbacks,identity,secret,pool,archive,bridge}
  const ingest=ingestHandler(opts)
  const ipc=await serveSocket('ingest',(action,profile,data)=>
    action==='drain' && profile==='probe' ? drain() : ingest(action,profile,data))
  const web=productionApp(opts).listen(8787,'127.0.0.1')
  await once(web,'listening')
  const {observe,dispatch}=createNotifier(smtpDelivery(smtp,origin))
  let active,last=0
  let monitored=new Set()
  async function maintain() {
    try {
      let verified=false
      try {
        const [stamp,hash]=readFileSync('/checks/verified','utf8').trim().split(' ')
        const [taken,,,expected]=readFileSync('/checks/last-artifact','utf8').trim().split(' ')
        const now=Date.now()/1000
        verified=hash===expected && /^[0-9a-f]{64}$/.test(hash) &&
          taken<=now && now-taken<4200 && stamp<=now && now-stamp<600
      } catch {}
      observe('copias de seguridad',!verified)
      const {rows}=await pool.query(`SELECT l.profile,l.generation FROM wa_control.links l JOIN wa_identity.users u
        ON u.id=l.owner_id WHERE l.linked AND l.enabled AND l.consent_at IS NOT NULL AND u.disabled_at IS NULL`)
      const next=new Set(rows.map(r=>r.profile))
      for(const profile of monitored) if(!next.has(profile)) observe('receptor '+profile,false)
      monitored=next
      await maintainReceivers(rows,bridge,observe)
      if(Date.now()-last>15*60000) {
        await archive.prune()
        await pool.query(`DELETE FROM wa_control.oauth WHERE expires<=now();
          DELETE FROM wa_control.audit WHERE at < now()-interval '90 days';`)
        await identity.prune()
        last=Date.now()
      }
      observe('mantenimiento',false)
    } catch { console.error('Revisar el mantenimiento del archivo.');observe('mantenimiento',true) }
    finally {dispatch()}
  }
  const tick=()=>{active??=maintain().finally(()=>{active=undefined})}
  const timer=setInterval(tick,60000)
  let draining
  function drain(){
    clearInterval(timer)
    draining??=Promise.all([active,new Promise(resolve=>web.close(resolve))]).then(()=>({drained:true}))
    return draining
  }
  const close=async()=>{
    await drain()
    await new Promise(resolve=>ipc.close(resolve))
    await archive.close()
    await pool.end()
    process.exit(0)
  }
  process.once('SIGINT',close)
  process.once('SIGTERM',close)
  tick()
}
start().catch(e=>{
  console.error('No se pudo completar la operación. Revisa configuración, correo o conexión.',/^[A-Z0-9_]{2,28}$/.test(e.code??'')?e.code:'')
  process.exitCode=1
})
