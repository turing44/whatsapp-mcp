import pg from 'pg'
import {readFileSync} from 'node:fs'
import {once} from 'node:events'
import {createInterface} from 'node:readline/promises'
import nodemailer from 'nodemailer'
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
  const ipc=await serveSocket('ingest',ingestHandler(opts))
  const web=productionApp(opts).listen(8787,'127.0.0.1')
  await once(web,'listening')
  const alerts=new Map()
  async function notify(name,condition) {
    if(!condition) { alerts.delete(name); return }
    const now=Date.now()
    const first=alerts.get(name)
    if(!first){alerts.set(name,now);return}
    if(!smtp?.host || now-first<5*60*1000) return
    const {host,port=465,user,password,from,to}=smtp
    const sender=nodemailer.createTransport({host,port,secure:port===465,requireTLS:true,
      auth:{user,pass:password},disableFileAccess:true,disableUrlAccess:true,connectionTimeout:10000})
    await sender.sendMail({from,to,subject:'Archivo familiar · Revisar servicio',
      text:'Se requiere atención en '+origin+'. Incidencia persistente en '+name+'. Revisa el panel y el estado de los contenedores.'}).catch(()=>console.error('No se pudo entregar la alerta por correo.'))
    alerts.set(name,now+55*60*1000)
  }
  let busy=false,last=0
  async function maintain() {
    if(busy) return
    busy=true
    try {
      let backupTime=0
      try {backupTime=Number(readFileSync('/checks/last','utf8'))} catch {}
      await notify('copias de seguridad',!backupTime || Date.now()/1000-backupTime>4200)
      const {rows}=await pool.query(`SELECT l.profile FROM wa_control.links l JOIN wa_identity.users u
        ON u.id=l.owner_id WHERE l.linked AND l.enabled AND u.disabled_at IS NULL`)
      for(const {profile} of rows) {
        try {
          let {state}=await bridge('status',profile)
          if(state==='offline') ({state}=await bridge('start',profile))
          await notify('receptor '+profile,state!=='connected')
        } catch { await notify('proveedor',true).catch(()=>{}) }
      }
      if(Date.now()-last>15*60000) {
        await archive.prune()
        await pool.query(`DELETE FROM wa_control.oauth WHERE expires<=now();
          DELETE FROM wa_control.audit WHERE at < now()-interval '90 days';
          `)
        await identity.prune()
        alerts.delete('mantenimiento')
        last=Date.now()
      }
    } catch { console.error('Revisar el mantenimiento del archivo.');await notify('mantenimiento',true).catch(()=>{}) }
    finally {busy=false}
  }
  await maintain()
  const timer=setInterval(maintain,60000)
  const close=async()=>{
    clearInterval(timer)
    web.close()
    ipc.close()
    await archive.close()
    await pool.end()
    process.exit(0)
  }
  process.once('SIGINT',close)
  process.once('SIGTERM',close)
}
start().catch(e=>{
  console.error('No se pudo completar la operación. Revisa configuración, correo o conexión.',/^[A-Z0-9_]{2,28}$/.test(e.code??'')?e.code:'')
  process.exitCode=1
})
