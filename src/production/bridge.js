import { mkdir,rename,stat,readdir,rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { client,serveSocket,validProfile } from './ipc.js'

// Única capa que conoce el adaptador. No hay credenciales de PostgreSQL en este proceso.
export function createBridge({factory,root,deliver,ttl=10*60*1000}) {
  const sessions=new Map(),locks=new Map()
  function serial(profile,run) {
    const next=(locks.get(profile)??Promise.resolve()).catch(()=>{}).then(run)
    locks.set(profile,next)
    return next.finally(()=>{ if(locks.get(profile)===next) locks.delete(profile) })
  }
  async function stop(profile) {
    const entry=sessions.get(profile)
    if(!entry) return
    clearTimeout(entry.timer)
    await entry.provider.stop()
    await entry.confirmation
    sessions.delete(profile)
  }
  async function handle(action,profile,data) {
    if(!validProfile(profile)) throw Error('Perfil inválido')
    if(action==='status') return sessions.get(profile)?.status??{state:'offline'}
    return serial(profile,async()=>{
      const entry=sessions.get(profile)
      if(action==='stop') return stop(profile)
      if(action==='code') {
        if(entry?.status.state!=='qr' || !/^\+?[1-9]\d{6,14}$/.test(data?.phone)) throw Error('Código no disponible')
        if(entry.last && Date.now()-entry.last<60000) throw Error('Espera un minuto')
        entry.last=Date.now()
        const code=await entry.provider.requestPairingCode(data.phone)
        return {code}
      }
      if(!['start','reset'].includes(action)) throw Error('Acción inválida')
      if(entry && action==='start' && !['logged_out','error'].includes(entry.status.state) && !(entry.status.state==='disconnected' && entry.status.reason)) return entry.status
      await stop(profile)
      const directory=root+'/'+profile
      if(action==='reset' && await stat(directory).catch(()=>null)) {
        await mkdir(root+'/.retired',{recursive:true,mode:0o700})
        await rename(directory,root+'/.retired/'+profile+'-'+randomUUID())
      }
      await mkdir(directory,{recursive:true,mode:0o700})
      const session={status:{state:'connecting'},verified:false}
      session.provider=factory({
        directory,historyDays:7,historyLimit:1000,
        async verifyOwner(jid) {
          await deliver('owner',profile,{jid})
          session.verified=true
        },
        onStatus({state,qr,reason}) {
          if(sessions.get(profile)!==session) return
          if(state==='connected' && !session.verified) return
          if(state!=='connected') {
            session.status=state==='qr'?{state,qr}:{state,reason}
            return
          }
          clearTimeout(session.timer)
          const confirming={state:'connecting'}
          session.status=confirming
          session.confirmation=deliver('connected',profile,{}).then(async()=>{
            if(session.status!==confirming) return
            session.status={state:'connected'}
            const old=root+'/.retired'
            for (const name of await readdir(old).catch(()=>[])) {
              if(name.slice(0,-37)===profile && /-[0-9a-f-]{36}$/.test(name))
                await rm(old+'/'+name,{recursive:true,force:true}).catch(()=>{})
            }
          }).catch(()=>{
            if(session.status===confirming) session.status={state:'error',reason:'unconfirmed'}
          })
        },
        async onEvent(event) {
          if(!session.verified || sessions.get(profile)!==session) throw Error('Falta verificar')
          await deliver('ingest',profile,event)
        }
      })
      sessions.set(profile,session)
      session.timer=setTimeout(()=>{
        if(sessions.get(profile)===session && !session.verified && session.status.state!=='connected')
          handle('stop',profile).catch(()=>{})
      },ttl)
      session.timer.unref()
      try { await session.provider.start() }
      catch { session.status={state:'error'} }
      return session.status
    })
  }
  return {handle,close:()=>Promise.allSettled([...sessions.keys()].map(p=>handle('stop',p)))}
}

export async function runBridge() {
  const {createProvider}=await import('../providers/index.js')
  const bridge=createBridge({factory:createProvider,root:'/sessions',deliver:client('ingest')})
  const server=await serveSocket('provider',bridge.handle)
  const shutdown=async()=>{server.close();await bridge.close();process.exit(0)}
  process.once('SIGINT',shutdown)
  process.once('SIGTERM',shutdown)
}
