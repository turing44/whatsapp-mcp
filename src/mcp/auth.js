import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import express from 'express'
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js'
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js'
import {
  InvalidClientMetadataError, InvalidGrantError, InvalidScopeError, InvalidTargetError, InvalidTokenError
} from '@modelcontextprotocol/sdk/server/auth/errors.js'
import { check, sha } from '../archive.js'

const secret = () => randomBytes(32).toString('base64url')
const now = () => Math.floor(Date.now()/1000)
const scopes = ['whatsapp.read','offline_access']

function destination(uri) {
  if (uri === 'https://claude.ai/api/mcp/auth_callback') return 'claude'
  if (uri === 'https://chatgpt.com/connector_platform_oauth_redirect' ||
    /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]+$/.test(uri)) return 'chatgpt'
}

// Almacén separado del archivo. Cada origen HTTPS y cada modo tienen concesiones independientes.
export function openAuth(path,origin,demo) {
  const db = new DatabaseSync(path,{timeout:3000})
  db.exec(`PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS auth (realm TEXT, kind TEXT, hash TEXT, expires INTEGER, data TEXT,
      PRIMARY KEY(realm,kind,hash))`)
  const realm = origin + (demo ? '/demo' : '/real')
  const put = (kind,key,ttl,value) => {
    db.prepare('DELETE FROM auth WHERE expires<=?').run(now())
    db.prepare('INSERT OR REPLACE INTO auth VALUES (?,?,?,?,?)')
      .run(realm,kind,sha(key),now()+ttl,JSON.stringify(value))
  }
  function read(kind,key,consume=false) {
    if (typeof key !== 'string') return
    const action = consume ? 'DELETE' : 'SELECT data'
    const row = db.prepare(`${action} FROM auth WHERE realm=? AND kind=? AND hash=? AND expires>? ${consume?'RETURNING data':''}`)
      .get(realm,kind,sha(key),now())
    return row && JSON.parse(row.data)
  }
  function issue(platform) {
    check(['chatgpt','claude'].includes(platform),'Elige chatgpt o claude.')
    const pass = randomBytes(16).toString('hex')
    put('pass',platform,600,sha(pass))
    return pass
  }
  function revoke() {
    db.prepare('DELETE FROM auth WHERE realm=? AND kind!=?').run(realm,'client')
  }
  return { put,read,issue,revoke,close:()=>db.close() }
}

function page(body) {
  return `<!doctype html><html lang="es"><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>WhatsApp · Consultas MCP</title>
  <style>body{font:18px/1.5 system-ui;background:#f1f5f4;color:#142f29;margin:8vh auto;max-width:29em;padding:1em}
  main{background:white;border-radius:20px;padding:1.5em}h1{font-size:1.45em}code{overflow-wrap:anywhere}
  input,button{box-sizing:border-box;font:inherit;width:100%;margin-top:.6em;border:1px solid #197458;border-radius:8px;padding:.65em}
  button{background:#125b48;color:white;cursor:pointer} [role=alert]{color:#a12716}</style>
  <main>${body}</main></html>`
}

function consent(platform,ticket,demo,error='') {
  return page(`<strong>${demo?'DEMOSTRACIÓN · DATOS FICTICIOS':'ARCHIVO PERSONAL · SOLO LECTURA'}</strong>
  <h1>Conectar ${platform==='chatgpt'?'ChatGPT':'Claude'}</h1>
  <p>Permitirás que consulte el texto de ${demo?'dos chats de ejemplo':'todos los chats que habilites para MCP, también en el futuro'}. Podrá mantener el acceso hasta que lo revoques.</p>
  <p>Continúa solo si iniciaste la conexión en tu cuenta. ${demo?'En la terminal de la demo puedes escribir <code>'+platform+'</code> y pulsar Intro. ':''}En otra terminal de la VM puedes ejecutar</p>
  <p><code>./wa code ${platform}${demo?' --demo':''}</code></p>
  <form method="post" action="/approve" autocomplete="off">
  <input type="hidden" name="ticket" value="${ticket}">
  ${error?'<p role="alert">'+error+'</p>':''}
  <label>Código temporal de la terminal<input required name="pass" type="password" maxlength="64" autocomplete="one-time-code" autocapitalize="off" spellcheck="false"></label>
  <button>Autorizar la lectura</button></form>
  <small>Para cancelar, cierra esta ventana. No pegues el código en un chat.</small>`)
}

function formHeaders(res) {
  // Con no-referrer, Chromium envía Origin: null en el POST de un formulario.
  // strict-origin conserva el origen sin exponer la ruta ni los parámetros OAuth.
  res.set('Referrer-Policy','strict-origin')
  res.set('Content-Security-Policy',"default-src 'none'; form-action 'self' https://chatgpt.com https://claude.ai; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
  return res.type('html')
}

function browserCookie(req) {
  return /(?:^|; *)__Host-wa=([\w-]{43})(?:;|$)/.exec(req.headers.cookie || '')?.[1]
}

export function secure(app,store,origin,demo) {
  const resource = new URL('/mcp',origin)
  app.get('/',(_req,res)=>{
    formHeaders(res).send(page(`<strong>${demo?'DEMOSTRACIÓN · DATOS FICTICIOS':'SOLO LECTURA'}</strong>
      <h1>Servidor MCP disponible</h1>
      <p>Usa esta URL al añadir el conector en ChatGPT o Claude.</p>
      <p><code>${resource.href}</code></p>
      <p>Selecciona OAuth con registro dinámico (DCR). La aplicación abrirá el formulario de autorización.</p>
      <p>Si ya lo tienes abierto, vuelve a esa pestaña e introduce allí el código.</p>`))
  })
  function validate(resourceParam,requested) {
    if (resourceParam && resourceParam.href !== resource.href) throw new InvalidTargetError('Recurso incorrecto')
    if (requested?.some(s => !scopes.includes(s))) throw new InvalidScopeError('Solo lectura')
  }
  function grant(kind,client,key,consume=false) {
    const data = store.read(kind,key)
    if (!data || client.client_id !== data.clientId || (consume && !store.read(kind,key,true))) {
      throw new InvalidGrantError('Concesión no válida')
    }
    return data
  }
  function tokens(clientId) {
    const access_token = secret()
    const refresh_token = secret()
    const expires_in = 3600
    store.put('access',access_token,expires_in,{ clientId, expiresAt:now()+expires_in })
    store.put('refresh',refresh_token,30*86400,{ clientId })
    return { access_token,token_type:'Bearer',expires_in,refresh_token,scope:scopes.join(' ') }
  }
  const provider = {
    clientsStore: {
      getClient: id => store.read('client',id),
      registerClient(client) {
        const targets = client.redirect_uris.map(destination)
        if (!targets[0] || targets.some(t => t !== targets[0]) ||
          !['none','client_secret_post'].includes(client.token_endpoint_auth_method ?? 'client_secret_post')) {
          throw new InvalidClientMetadataError('Cliente o retorno no admitido')
        }
        store.put('client',client.client_id,365*86400,client)
        return client
      }
    },
    async authorize(client,params,res) {
      validate(params.resource,params.scopes)
      const ticket = secret()
      // Dos autorizaciones en el mismo navegador pueden coexistir.
      const browser = browserCookie(res.req) ?? secret()
      const platform = destination(params.redirectUri)
      store.put('ticket',ticket,600,{ platform,clientId:client.client_id,params,browser:sha(browser) })
      res.cookie('__Host-wa',browser,{ secure:true,httpOnly:true,sameSite:'lax',path:'/',maxAge:600000 })
      formHeaders(res).send(consent(platform,ticket,demo))
    },
    async challengeForAuthorizationCode(client,code) {
      return grant('code',client,code).challenge
    },
    async exchangeAuthorizationCode(client,code,_verifier,redirectUri,target) {
      // El SDK ya verificó PKCE S256.
      validate(target)
      const data = grant('code',client,code,true)
      if (redirectUri && redirectUri !== data.redirect) throw new InvalidGrantError('Retorno incorrecto')
      return tokens(data.clientId)
    },
    async exchangeRefreshToken(client,token,requested,target) {
      validate(target,requested)
      return tokens(grant('refresh',client,token,true).clientId)
    },
    async verifyAccessToken(token) {
      const info = store.read('access',token)
      if (!info) throw new InvalidTokenError('Acceso no autorizado')
      return { ...info,token,scopes,resource }
    },
    async revokeToken(client,{ token }) {
      for (const kind of ['refresh','access']) {
        if (store.read(kind,token)?.clientId === client.client_id) store.read(kind,token,true)
      }
    }
  }
  app.post('/approve',express.urlencoded({ extended:false, limit:'2kb',inflate:false }),(req,res)=>{
    const { ticket,pass } = req.body ?? {}
    const reject = message => res.status(403).type('text').send(message)
    if (req.headers.origin !== origin) {
      return reject('No se pudo verificar el origen. Abre de nuevo el conector en el navegador habitual, sin cambiar de dominio.')
    }
    const pending = store.read('ticket',ticket)
    if (!pending) return reject('Formulario caducado o ya utilizado. Vuelve a conectar desde la aplicación.')
    const browser = browserCookie(req)
    if (!browser || sha(browser)!==pending.browser) {
      return reject('Falta la cookie de sesión. Permite cookies y reinicia la conexión en el mismo navegador.')
    }
    const expected = store.read('pass',pending.platform)
    if (!expected || typeof pass !== 'string' || sha(pass.trim().toLowerCase())!==expected) {
      const error = !expected ? 'Genera un código nuevo para esta aplicación. El anterior puede haber caducado o haberse usado.' :
        'El código no coincide. Pega el último generado para esta aplicación y este dominio.'
      return formHeaders(res.status(403)).send(consent(pending.platform,ticket,demo,error))
    }
    store.read('ticket',ticket,true)
    store.read('pass',pending.platform,true)
    const { params,clientId } = pending
    const code = secret()
    store.put('code',code,90,{ clientId,challenge:params.codeChallenge,redirect:params.redirectUri })
    const redirect = new URL(params.redirectUri)
    redirect.searchParams.set('code',code)
    if (params.state !== undefined) redirect.searchParams.set('state',params.state)
    res.redirect(303,redirect.href)
  })
  // Algunos clientes consultan el documento raíz antes de probar el de /mcp.
  app.get('/.well-known/oauth-protected-resource',(_req,res)=>res.json({
    resource:resource.href,authorization_servers:[new URL(origin).href],scopes_supported:scopes
  }))
  app.use(mcpAuthRouter({
    provider,issuerUrl:new URL(origin),resourceServerUrl:resource,scopesSupported:scopes,
    clientRegistrationOptions:{ clientSecretExpirySeconds:0 }
  }))
  app.use('/mcp',requireBearerAuth({
    verifier:provider,requiredScopes:['whatsapp.read'],expectedResource:resource,
    resourceMetadataUrl:origin+'/.well-known/oauth-protected-resource/mcp'
  }))
}
