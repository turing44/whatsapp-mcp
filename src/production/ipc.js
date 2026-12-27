import http from 'node:http'
import express from 'express'
import { chmodSync,lstatSync,unlinkSync } from 'node:fs'
import { once } from 'node:events'

export const validProfile=p=>typeof p==='string' && /^[a-z][a-z0-9-]{0,23}$/.test(p)
export const socketFile=role=>(process.env.WA_IPC || '/ipc')+'/'+role+'.sock'
export function client(role) {
  return (action,profile,data=null)=>new Promise((resolve,reject)=>{
    const req=http.request({socketPath:socketFile(role),path:'/',method:'POST',
      headers:{'content-type':'application/json'},signal:AbortSignal.timeout(action==='status'?2000:30000)},res=>{
      let value=''
      res.setEncoding('utf8')
      res.on('data',chunk=>{value+=chunk})
      res.on('end',()=>{
        if (res.statusCode!==200) return reject(Object.assign(new Error('Servicio de enlace no disponible'), {code:res.statusCode===403?'RECEIVER_DENIED':'RECEIVER_UNAVAILABLE'}))
        try { resolve(JSON.parse(value)) } catch(e) { reject(e) }
      })
      res.on('error',reject)
    })
    req.on('error',reject)
    req.end(JSON.stringify({profile,action,data}))
  })
}

export async function serveSocket(role,handle) {
  const file=socketFile(role)
  if(lstatSync(file,{throwIfNoEntry:false})?.isSocket()) unlinkSync(file)
  const app=express()
  app.disable('x-powered-by')
  app.post('/',express.json({limit:'1mb',inflate:false}),async(req,res)=>{
    const {profile,action,data}=req.body
    if(!validProfile(profile)) return res.sendStatus(400)
    res.json((await handle(action,profile,data))??{})
  })
  app.use((error,_req,res,_next)=>res.status(error.code==='RECEIVER_DENIED'?403:503).end())
  const server=app.listen(file)
  await once(server,'listening')
  chmodSync(file,0o600)
  return server
}
