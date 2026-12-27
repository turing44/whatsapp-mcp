import express from 'express'
import {rateLimit} from 'express-rate-limit'
import {isIP} from 'node:net'
import {createHmac} from 'node:crypto'
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {oauth,audit} from './oauth.js'
import {panel} from './panel.js'
import {render} from './views.js'

export function ingestHandler({pool,secret,archive}) {
  return async(action,profile,data)=>{
    if(action==='owner' && typeof data?.jid==='string' && /^\d+@(s\.whatsapp\.net|lid)$/.test(data.jid)) {
      const pin=createHmac('sha256',secret).update('owner:'+data.jid).digest('hex')
      const result=await pool.query(`UPDATE wa_control.links SET phone_hash=$2 WHERE profile=$1 AND enabled
        AND (phone_hash IS NULL OR phone_hash=$2)`,[profile,pin])
      if(result.rowCount===1) return
    }
    if(action==='connected') {
      const result=await pool.query(`UPDATE wa_control.links SET linked=true, linked_at=coalesce(linked_at,now())
        WHERE profile=$1 AND enabled AND phone_hash IS NOT NULL`,[profile])
      if(result.rowCount===1) return
    }
    if(action==='ingest') {
      const result=await pool.query(`SELECT 1 FROM wa_control.links l JOIN wa_identity.users u ON l.owner_id=u.id
        WHERE profile=$1 AND enabled AND phone_hash IS NOT NULL AND u.disabled_at IS NULL`,[profile])
      if(result.rowCount===1) return archive.ingest(profile,data)
    }
    throw Error('Evento no autorizado')
  }
}

export function productionApp(options) {
  const {pool,origin,identity,archive,callbacks=[]}=options
  const domain=new URL(origin).host
  const app=express()
  app.disable('etag')
  app.disable('x-powered-by')
  // Solo cloudflared comparte el bucle local. No usar cadenas de proxy que aporte el navegador.
  app.set('trust proxy','loopback')
  const sources=[origin,'https://chatgpt.com','https://claude.ai',...callbacks.map(u=>new URL(u).origin)]
  app.use((req,res,next)=>{
    if(req.headers.host!==domain && req.path!=='/healthz') return res.status(421).end()
    const cf=req.headers['cf-connecting-ip']
    if(isIP(cf??'')) req.headers['x-forwarded-for']=cf
    else delete req.headers['x-forwarded-for']
    res.set({'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY',
      'Referrer-Policy':'strict-origin','Strict-Transport-Security':'max-age=31536000',
      'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://accounts.google.com "+sources.join(' ')})
    next()
  })
  app.use(rateLimit({limit:300,windowMs:60000,legacyHeaders:false,standardHeaders:true}))
  app.use(['/link','/restart','/pair-code'],rateLimit({limit:12,windowMs:60000,legacyHeaders:false,standardHeaders:true}))
  app.get('/healthz',async(req,res)=>{
    if(req.headers.host==='127.0.0.1:8787') await pool.query('SELECT 1 FROM wa_control.links LIMIT 1')
    res.json({ok:true})
  })
  app.use('/mcp',(req,res,next)=>req.headers.origin && !sources.includes(req.headers.origin)?res.sendStatus(403):next())
  const auth=oauth(app,options)
  app.post('/mcp',express.json({limit:'96kb',inflate:false}),async(req,res)=>{
    const {profile,actor}=req.auth.extra
    if(req.body?.method==='tools/call') await audit(pool,actor,profile,'consulta MCP')
    const server=await archive.tools(profile)
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true})
    res.once('close',()=>server.close().catch(()=>{}))
    await server.connect(transport)
    await transport.handleRequest(req,res,req.body)
  })
  app.all('/mcp',(_req,res)=>res.set('Allow','POST').status(405).end())
  app.use(identity.router)
  panel(app,options,auth)
  app.use((_req,res)=>res.status(404).end())
  app.use((err,_req,res,_next)=>{
    if(res.headersSent) return res.end()
    const status=[400,403,413,415].includes(err.status)?err.status:503
    if(status===503) console.error('Operación no completada',/^[A-Z0-9_]{2,28}$/.test(err.code??'')?err.code:'')
    res.status(status).send(render('Operación pendiente','<section class="card"><h1>No se pudo completar</h1><p>Comprueba los datos y vuelve a intentarlo desde la aplicación.</p><a href="/">Volver al panel</a></section>'))
  })
  return app
}
