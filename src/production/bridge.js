import {mkdir,lstat,readdir,rm} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {openOutbox} from '../providers/outbox.js'
import {client,serveSocket,validProfile} from './ipc.js'

// El puente solo recibe una autorización de sesión. No conoce las claves de PostgreSQL.
export function createBridge({factory,root,deliver,ttl=10*60*1000}) {
  const sessions=new Map(),locks=new Map()
  let closing=false
  function serial(profile,run) {
    const next=(locks.get(profile)??Promise.resolve()).catch(()=>{}).then(run)
    locks.set(profile,next)
    return next.finally(()=>{ if(locks.get(profile)===next) locks.delete(profile) })
  }
  async function stop(profile) {
    const entry=sessions.get(profile)
    if(!entry) return
    clearTimeout(entry.timer)
    try {
      await entry.provider.stop()
      await entry.confirmation
      return entry.outbox.status().pending
    } finally {
      sessions.delete(profile)
      entry.outbox.close()
    }
  }
  function status(entry) {
    if(!entry) return {state:'offline'}
    return {...entry.status,generation:entry.generation,coverage:entry.outbox.status()}
  }
  async function handle(action,profile,data) {
    if(closing || !validProfile(profile)) throw Error('Receptor no disponible')
    if(action==='status' && sessions.has(profile)) return status(sessions.get(profile))
    return serial(profile,async()=>{
      const entry=sessions.get(profile)
      if(action==='status') {
        if(entry) return status(entry)
        const directory=root+'/'+profile
        if(!(await lstat(directory).catch(()=>null))?.isDirectory() ||
          !(await lstat(directory+'/outbox.sqlite').catch(()=>null))?.isFile()) return {state:'offline'}
        const box=openOutbox(directory)
        try {return {state:'offline',generation:box.generation,coverage:box.status()}}
        finally {box.close()}
      }
      if(action==='stop') {
        if(!data?.receiver || entry?.receiver===data.receiver) await stop(profile)
        return
      }
      const generation=data?.generation
      if(!Number.isSafeInteger(generation) || generation<0 || (entry && generation<entry.generation))
        throw Error('Sesión obsoleta')
      if(action==='contacts') {
        if(entry?.generation!==generation || !entry?.verified || entry.status.state!=='connected' ||
          (entry.lastRefresh && Date.now()-entry.lastRefresh<60000)) throw Error('Agenda no disponible')
        entry.lastRefresh=Date.now()
        return {updated:await entry.provider.refreshContacts()}
      }
      if(action==='code') {
        if(entry?.generation!==generation || entry.status.state!=='qr' || !/^\+?[1-9]\d{6,14}$/.test(data.phone)) throw Error('Código no disponible')
        if(entry.last && Date.now()-entry.last<60000) throw Error('Espera un minuto')
        entry.last=Date.now()
        const code=await entry.provider.requestPairingCode(data.phone)
        return {code}
      }
      if(!['start','reset'].includes(action)) throw Error('Acción inválida')
      if(entry?.generation===generation && !['logged_out','error'].includes(entry.status.state)
          && !(entry.status.state==='disconnected' && entry.status.reason)) return status(entry)
      await stop(profile)
      const directory=root+'/'+profile
      const receiver=randomUUID()
      const send=(type,details={})=>deliver(type,profile,{generation,receiver,...details})
      await send('begin')
      await mkdir(directory,{recursive:true,mode:0o700})
      if(!(await lstat(directory)).isDirectory()) throw Error('Directorio inválido')
      const outbox=openOutbox(directory)
      const session={generation,receiver,outbox,status:{state:'connecting'},verified:false}
      try {
        if(outbox.generation>generation) throw Error('La sesión es posterior al archivo')
        if(outbox.generation<generation) {
          // Repetible tras un corte. Solo se retiran las credenciales de la sesión sustituida.
          for(const suffix of ['','-wal','-shm','-journal'])
            await rm(directory+'/session.sqlite'+suffix,{force:true})
          outbox.setGeneration(generation)
        }
        session.provider=factory({
          directory,outbox,historyDays:7,historyLimit:1000,
          async verifyOwner(jid,alternative) {
            let checked
            try { checked=await send('owner',{jid,alternative}) }
            catch(error) {
              if(error.code!=='RECEIVER_DENIED') error.code='RECEIVER_UNAVAILABLE'
              throw error
            }
            session.verified=true
            return checked
          },
          onStatus({state,qr,reason}) {
            if(sessions.get(profile)!==session || (state==='connected' && !session.verified)) return
            if(state!=='connected') {
              session.status=state==='qr'?{state,qr}:{state,reason}
              return
            }
            clearTimeout(session.timer)
            const confirming={state:'connecting'}
            session.status=confirming
            session.confirmation=send('connected').then(()=>{
              if(session.status===confirming) session.status={state:'connected'}
            }).catch(()=>{
              if(session.status===confirming) session.status={state:'error',reason:'unconfirmed'}
            })
          },
          async onEvent(event) {
            if(!session.verified || sessions.get(profile)!==session) throw Error('Falta verificar')
            return send('ingest',{event})
          }
        })
      } catch(e) {outbox.close();throw e}
      sessions.set(profile,session)
      session.timer=setTimeout(()=>{
        if(sessions.get(profile)===session && !session.verified)
          handle('stop',profile,{receiver}).catch(()=>{})
      },ttl)
      session.timer.unref()
      try { await session.provider.start() }
      catch { if(!session.status.reason) session.status={state:'error',reason:'session-start-failed'} }
      return status(session)
    })
  }
  async function prune() {
    // También se purgan las colas de cuentas pausadas y sesiones heredadas abandonadas.
    for(const dir of await readdir(root,{withFileTypes:true})) {
      if(!dir.isDirectory() || !validProfile(dir.name)) continue
      await serial(dir.name,async()=>{
        const session=sessions.get(dir.name)
        if(session) return session.outbox.prune()
        const path=root+'/'+dir.name
        if(!(await lstat(path+'/outbox.sqlite').catch(()=>null))?.isFile()) return
        const box=openOutbox(path)
        box.close()
      })
    }
    const retired=root+'/.retired'
    for(const name of await readdir(retired).catch(()=>[])) {
      if(!validProfile(name.slice(0,-37)) || !/-[0-9a-f-]{36}$/.test(name)) continue
      const file=retired+'/'+name,stat=await lstat(file)
      if(stat.isDirectory() && stat.ctimeMs<Date.now()-86400000) await rm(file,{recursive:true,force:true})
    }
  }
  async function close(){
    closing=true
    await Promise.allSettled([...locks.values()])
    const results=await Promise.allSettled([...sessions.keys()].map(stop))
    if(results.some(r=>r.status==='rejected')) throw Error('Cierre incompleto')
    return results.every(r=>!r.value)
  }
  return {handle,prune,close}
}

export async function runBridge() {
  const {createProvider}=await import('../providers/index.js')
  const bridge=createBridge({factory:createProvider,root:'/sessions',deliver:client('ingest')})
  const server=await serveSocket('provider',bridge.handle)
  const clean=()=>bridge.prune().catch(()=>console.error('No se pudo revisar la cola local.'))
  const timer=setInterval(clean,15*60000)
  await clean()
  const shutdown=async()=>{
    clearInterval(timer)
    await new Promise(resolve=>server.close(resolve))
    try { process.exit(await bridge.close()?0:75) } catch { process.exit(1) }
  }
  process.once('SIGINT',shutdown)
  process.once('SIGTERM',shutdown)
}
