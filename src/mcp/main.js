import { createServer } from 'node:http'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { readFileSync,existsSync,unlinkSync } from 'node:fs'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { atomicWrite,check,UserError } from '../archive.js'
import { createTools,openSource,familySource } from './tools.js'
import { application } from './http.js'
import { openAuth } from './auth.js'

const [command,...args] = process.argv.slice(2)
const demo = command==='preview' || args.includes('--demo')
const family = !demo && process.env.WA_FAMILY==='1'
const file = 'private/mcp/origin'
const state = demo ? 'private/.demo-'+process.getuid() : 'private/mcp'
const active = state+'/.mcp-active'
const authFile = state+'/auth.sqlite'

function showCode(store,platform,origin,profile) {
  if (family) {
    const source = familySource().open(profile)
    source.db.close()
    console.log('Perfil autorizado:',profile)
  }
  const code = store.issue(platform,profile)
  console.log('Comprueba que el formulario abierto por la aplicación tiene este dominio:',new URL(origin).host)
  console.log('Código de un solo uso para '+platform+' (10 minutos):',code)
}

function https(value) {
  check(/^https:\/\/[a-z0-9.-]+(:\d{1,5})?\/?$/.test(value) && new URL(value).hostname.includes('.'),
    'Usa un origen HTTPS dedicado, sin ruta. Ejemplo: https://consultas.example.org')
  return new URL(value).origin
}

async function stdio() {
  const source = openSource(demo)
  const server = createTools(source)
  server.server.onclose = () => source.db.close()
  await server.connect(new StdioServerTransport())
}

// No se abre ningún túnel salvo con preview. Se reserva primero el puerto y
// se mantiene la respuesta 503 hasta conocer el origen OAuth de la demo.
function quickTunnel(port) {
  const tunnel = spawn('cloudflared',['tunnel','--no-autoupdate','--url','http://127.0.0.1:'+port],
    {stdio:['ignore','ignore','pipe']})
  const url = new Promise((resolve,reject)=>{
    const timeout = setTimeout(()=>reject(new UserError('Cloudflare no devolvió una URL en 45 segundos.')),45000)
    const lines = createInterface({input:tunnel.stderr})
    lines.on('line',line=>{
      const match = line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/)
      if (match) { clearTimeout(timeout); resolve(match[0]) }
    })
    const failure = () => {
      clearTimeout(timeout)
      reject(new UserError('No se pudo iniciar el túnel. Comprueba cloudflared y la red.'))
    }
    tunnel.once('error',failure)
    tunnel.once('exit',failure)
  })
  return { tunnel,url }
}

async function serve() {
  const preview = command==='preview'
  const source = family ? familySource() : openSource(demo)
  const port = preview ? 0 : Number(process.env.WA_PORT ?? 8787)
  let app,store,tunnel,terminal,started=false
  const http = createServer({requestTimeout:30000,headersTimeout:12000},(req,res)=>{
    if (app) app(req,res)
    else res.writeHead(503).end()
  })
  const { promise:stopped,resolve:stop } = Promise.withResolvers()
  process.once('SIGINT',stop)
  process.once('SIGTERM',stop)
  try {
    let origin
    if (!preview) {
      check(existsSync(file),'Ejecuta ./wa setup https://tu-dominio antes de servir MCP.')
      origin = https(readFileSync(file,'utf8').trim())
    }
    http.listen(port,!preview && process.env.WA_CONTAINER==='1' ? '0.0.0.0' : '127.0.0.1')
    await once(http,'listening')
    if (preview) {
      const session = quickTunnel(http.address().port)
      tunnel = session.tunnel
      tunnel.once('exit',stop)
      const address = await Promise.race([session.url,stopped])
      if (!address) return
      origin = https(address)
    }
    store = openAuth(authFile,origin,demo,family)
    app = application(source,store,origin)
    atomicWrite(active,origin)
    started=true
    console.error(demo ? 'MCP DE PRUEBA · datos ficticios' : 'MCP de lectura · solo chats con mcp=true')
    console.error('URL del conector:',origin+'/mcp')
    console.error('OAuth con registro dinámico (DCR). Abre la autorización desde la aplicación.')
    if (demo && process.stdin.isTTY && process.stdout.isTTY) {
      console.error('Para obtener el código, escribe chatgpt o claude aquí y pulsa Intro. Ctrl+C detiene la demo.')
      terminal = createInterface({input:process.stdin,output:process.stdout})
      terminal.once('SIGINT',stop)
      terminal.on('line',line=>{
        const platform=line.trim().toLowerCase()
        if (platform==='chatgpt' || platform==='claude') showCode(store,platform,origin)
        else console.error('Escribe chatgpt o claude y pulsa Intro.')
      })
    }
    console.error('También puedes usar otra terminal con el mismo usuario:')
    const cmd = family ? './familia codigo PERFIL ' : './wa code '
    for (const platform of ['chatgpt','claude']) console.error(cmd+platform+(demo?' --demo':''))
    await stopped
  } finally {
    terminal?.close()
    tunnel?.kill()
    http.close()
    http.closeAllConnections()
    if (started && existsSync(active)) unlinkSync(active)
    if (demo) store?.revoke()
    store?.close()
    source.db?.close()
  }
}

async function main() {
  const params = args.filter(x=>x!=='--demo')
  if (command==='setup') {
    check(!demo && params.length===1,'Uso: ./wa setup https://tu-dominio')
    const origin = https(params[0])
    atomicWrite(file,origin)
    console.log('Origen guardado. Configura el proxy HTTPS hacia 127.0.0.1:8787.')
  } else if (command==='code' || command==='revoke') {
    const path = command==='revoke' && !demo && !existsSync(active) ? file : active
    check(existsSync(path),'Inicia el servidor correspondiente y usa la misma cuenta de Linux en ambas terminales.')
    const origin = https(readFileSync(path,'utf8').trim())
    const store = openAuth(authFile,origin,demo,family)
    try {
      if (command==='revoke') {
        store.revoke(family ? params[0] : null)
        console.log('Accesos revocados para',origin,demo?'(demo)':'(archivo)')
      } else {
        check(process.stdout.isTTY,'Muestra el código únicamente en una terminal privada.')
        showCode(store,params[0],origin,family ? params[1] : null)
      }
    } finally { store.close() }
  } else {
    check(!params.length,'Opción no reconocida.')
    if (command==='mcp') await stdio()
    else if (command==='serve' || command==='preview') await serve()
    else throw new UserError('Comando MCP no reconocido.')
  }
}

main().catch(e=>{
  console.error(e instanceof UserError ? e.message : e.code==='EADDRINUSE' ? 'Puerto ocupado.' :
    'Error de MCP. Comprueba el archivo, la configuración, los permisos y el puerto.')
  process.exitCode = 1
})
