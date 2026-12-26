import express from 'express'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { secure } from './auth.js'
import { createTools } from './tools.js'

export function application(source,store,origin) {
  const app = express()
  app.disable('x-powered-by')
  app.disable('etag')
  app.set('trust proxy','loopback')
  app.use((req,res,next)=>{
    res.set({ 'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
      'X-Frame-Options':'DENY','Referrer-Policy':'no-referrer' })
    if (req.path==='/mcp' && req.headers.origin &&
      ![origin,'https://chatgpt.com','https://claude.ai'].includes(req.headers.origin)) {
      return res.status(403).end()
    }
    next()
  })
  app.get('/healthz',(_req,res)=>res.json({ok:true}))
  secure(app,store,origin,source.demo)
  app.post('/mcp',express.json({limit:'96kb',inflate:false} ), async (req,res)=>{
    const server = createTools(source)
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator:undefined, enableJsonResponse:true
    })
    res.once('close',()=>server.close().catch(()=>{}))
    await server.connect(transport)
    await transport.handleRequest(req,res,req.body)
  })
  app.all('/mcp',(_req,res)=>res.set('Allow','POST').status(405).end())
  app.use((_req,res)=>res.status(404).end())
  app.use((err,_req,res,_next)=>{
    if (res.headersSent) return res.end()
    res.status([400,413,415].includes(err.status)?err.status:500).json({error:'Solicitud no procesada'})
  })
  return app
}
