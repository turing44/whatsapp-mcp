import { randomBytes, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import express from 'express'
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js'
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js'
import {
  InvalidClientMetadataError, InvalidGrantError, InvalidTargetError, InvalidTokenError
} from '@modelcontextprotocol/sdk/server/auth/errors.js'
import { check, sha } from '../archive.js'
import { accessSeconds, agreedScopes, offlineScope, persistentSeconds, readScope, scopes } from './oauth-scopes.js'

const secret = () => randomBytes(32).toString('base64url')
const now = () => Math.floor(Date.now()/1000)

function destination(uri) {
  if (uri === 'https://claude.ai/api/mcp/auth_callback') return 'claude'
  if (uri === 'https://chatgpt.com/connector_platform_oauth_redirect' ||
    /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]+$/.test(uri)) return 'chatgpt'
}

// Almacén separado del archivo. Cada origen HTTPS y cada modo tienen concesiones independientes.
export function validProfile(id) {
  return typeof id==='string' && /^[a-z][a-z0-9-]{0,23}$/.test(id)
}

export function openAuth(path,origin,demo,family=false) {
  const db = new DatabaseSync(path,{timeout:3000})
  db.exec(`PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS auth (realm TEXT, kind TEXT, hash TEXT, expires INTEGER, data TEXT,
      PRIMARY KEY(realm,kind,hash));
    CREATE TABLE IF NOT EXISTS oauth_grants (
      id TEXT PRIMARY KEY, realm TEXT NOT NULL, client_id TEXT NOT NULL, profile TEXT, scopes TEXT NOT NULL,
      granted_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS oauth_grants_binding
      ON oauth_grants(realm,client_id,coalesce(profile,'')) WHERE revoked_at IS NULL`)
  const realm = origin + (demo ? '/demo' : family ? '/family' : '/real')
  const put = (kind,key,ttl,value) => {
    db.prepare('DELETE FROM auth WHERE expires<=?').run(now())
    db.prepare('INSERT OR REPLACE INTO auth VALUES (?,?,?,?,?)')
      .run(realm,kind,sha(key),now()+ttl,JSON.stringify(value))
  }
  function read(kind,key,consume=false) {
    if (typeof key !== 'string' || key.length>512) return
    const action = consume ? 'DELETE' : 'SELECT data'
    const row = db.prepare(`${action} FROM auth WHERE realm=? AND kind=? AND hash=? AND expires>? ${consume?'RETURNING data':''}`)
      .get(realm,kind,sha(key),now())
    return row && JSON.parse(row.data)
  }
  // El servidor y la terminal de administración pueden escribir a la vez.
  // El consumo de una concesión y la entrega de la siguiente deben ser atómicos.
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  transaction(()=>{
    // Los permisos anteriores a este esquema carecen de consentimiento verificable.
    if (db.prepare('PRAGMA user_version').get().user_version===0) {
      db.exec(`DELETE FROM auth WHERE kind IN ('ticket','code','refresh','access');
        PRAGMA user_version=1`)
    }
  })

  function revokeGrant(id) {
    db.prepare('UPDATE oauth_grants SET revoked_at=? WHERE realm=? AND id=? AND revoked_at IS NULL')
      .run(now(),realm,id)
  }
  function approve(clientId,profile,selected) {
    const grantedAt=now()
    const id=randomUUID()
    const expires=grantedAt+(selected.includes(offlineScope)?persistentSeconds:accessSeconds)
    db.prepare(`DELETE FROM oauth_grants WHERE coalesce(revoked_at,expires_at) <= ?`).run(grantedAt-90*86400)
    db.prepare(`UPDATE oauth_grants SET revoked_at=?
      WHERE realm=? AND client_id=? AND profile IS ? AND revoked_at IS NULL`).run(grantedAt,realm,clientId,profile)
    db.prepare('INSERT INTO oauth_grants VALUES(?,?,?,?,?,?,?,NULL)')
      .run(id,realm,clientId,profile,JSON.stringify(selected),grantedAt,expires)
    return id
  }
  function grant(id, includeRevoked=false) {
    if (typeof id!=='string') return
    const row=db.prepare(`SELECT client_id AS clientId,profile,scopes,expires_at AS expires
      FROM oauth_grants WHERE id=? AND realm=? AND expires_at>?
      ${includeRevoked?'':'AND revoked_at IS NULL'}`).get(id,realm,now())
    return row && { ...row, id, scopes:JSON.parse(row.scopes) }
  }
  function spendRefresh(key) {
    db.prepare("UPDATE auth SET kind='spent_refresh' WHERE realm=? AND kind='refresh' AND hash=?")
      .run(realm,sha(key))
  }
  function issue(platform,profile=null) {
    check(['chatgpt','claude'].includes(platform),'Elige chatgpt o claude.')
    check(family ? validProfile(profile) : profile===null,'Indica un perfil válido.')
    const pass = randomBytes(16).toString('hex')
    db.prepare(`DELETE FROM auth WHERE realm=? AND kind='pass'
      AND json_extract(data,'$.platform')=? AND json_extract(data,'$.profile') IS ?`)
      .run(realm,platform,profile)
    put('pass',platform+':'+pass,600,{platform,profile})
    return pass
  }
  function revoke(profile=null) {
    if (family) {
      check(validProfile(profile),'Indica el perfil que quieres revocar.')
      db.prepare(`DELETE FROM auth WHERE realm=? AND kind='pass'
        AND json_extract(data,'$.profile')=?`).run(realm,profile)
      db.prepare('UPDATE oauth_grants SET revoked_at=? WHERE realm=? AND profile=? AND revoked_at IS NULL')
        .run(now(),realm,profile)
    } else {
      db.prepare("DELETE FROM auth WHERE realm=? AND kind<>'client'").run(realm)
      db.prepare('UPDATE oauth_grants SET revoked_at=? WHERE realm=? AND revoked_at IS NULL').run(now(),realm)
    }
  }
  return { put,read,approve,grant,revokeGrant,spendRefresh,
    issue:(...args)=>transaction(()=>issue(...args)),revoke:(...args)=>transaction(()=>revoke(...args)),
    family,transaction,close:()=>db.close() }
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

function consent(platform,ticket,demo,family,selected,error='') {
  return page(`<strong>${demo?'DEMOSTRACIÓN · DATOS FICTICIOS':'ARCHIVO PERSONAL · SOLO LECTURA'}</strong>
  <h1>Conectar ${platform==='chatgpt'?'ChatGPT':'Claude'}</h1>
  <p>Permitirás que consulte el texto de ${demo?'dos chats de ejemplo':family?'los chats habilitados del perfil asociado a tu código, también los que habilites en el futuro':'todos los chats que habilites para MCP, también en el futuro'}.
  ${selected.includes(offlineScope)?'Podrá renovar el acceso durante un máximo de 30 días desde esta autorización.':'Tendrá acceso durante una hora como máximo, sin renovación.'}</p>
  <p>Continúa solo si iniciaste la conexión en tu cuenta. ${demo?'En la terminal de la demo puedes escribir <code>'+platform+'</code> y pulsar Intro. ':''}En otra terminal de la VM puedes ejecutar</p>
  <p><code>${family?'./familia codigo PERFIL '+platform:'./wa code '+platform+(demo?' --demo':'')}</code></p>
  <form method="post" action="/approve" autocomplete="off">
  <input type="hidden" name="ticket" value="${ticket}">
  ${error?'<p role="alert">'+error+'</p>':''}
  ${family?'<label>Tu perfil familiar<input required name="profile" maxlength="24" autocomplete="off" autocapitalize="off" spellcheck="false"></label>':''}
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
  function validate(resourceParam) {
    if (resourceParam && resourceParam.href !== resource.href) throw new InvalidTargetError('Recurso incorrecto')
  }
  function credential(kind,client,key) {
    const data = store.read(kind,key)
    const grant = store.grant(data?.grantId)
    if (!grant || client.client_id !== grant.clientId) throw new InvalidGrantError('Concesión no válida')
    return { data, grant }
  }
  function tokens(grant,selected) {
    const issuedAt = now()
    const expires_in = Math.min(accessSeconds,grant.expires-issuedAt)
    if (expires_in<=0 || (store.family && !validProfile(grant.profile))) {
      throw new InvalidGrantError('Perfil no autorizado o acceso caducado')
    }
    const access_token = secret()
    const reply = { access_token,token_type:'Bearer',expires_in,scope:selected.join(' ') }
    store.put('access',access_token,expires_in,{ grantId:grant.id, scopes:selected,expiresAt:issuedAt+expires_in })
    if (selected.includes(offlineScope)) {
      reply.refresh_token=secret()
      store.put('refresh',reply.refresh_token,grant.expires-now(),{ grantId:grant.id })
    }
    return reply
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
      validate(params.resource)
      const selected=agreedScopes(params.scopes?.length?params.scopes:[readScope])
      const ticket = secret()
      // Dos autorizaciones en el mismo navegador pueden coexistir.
      const browser = browserCookie(res.req) ?? secret()
      const platform = destination(params.redirectUri)
      store.put('ticket',ticket,600,{ platform,clientId:client.client_id,params:{...params,scopes:selected},browser:sha(browser) })
      res.cookie('__Host-wa',browser,{ secure:true,httpOnly:true,sameSite:'lax',path:'/',maxAge:600000 })
      formHeaders(res).send(consent(platform,ticket,demo,store.family,selected))
    },
    async challengeForAuthorizationCode(client,code) {
      return credential('code',client,code).data.challenge
    },
    async exchangeAuthorizationCode(client,code,_verifier,redirectUri,target) {
      // El SDK ya verificó PKCE S256.
      validate(target)
      return store.transaction(()=>{
        const { data, grant } = credential('code',client,code)
        if (redirectUri && redirectUri !== data.redirect) throw new InvalidGrantError('Retorno incorrecto')
        store.read('code',code,true)
        return tokens(grant,grant.scopes)
      })
    },
    async exchangeRefreshToken(client,token,requested,target) {
      validate(target)
      return store.transaction(()=>{
        const { grant } = credential('refresh',client,token)
        if (!grant.scopes.includes(offlineScope)) throw new InvalidGrantError('Renovación no autorizada')
        const selected=agreedScopes(requested,grant.scopes)
        store.spendRefresh(token)
        return tokens(grant,selected)
      })
    },
    async verifyAccessToken(token) {
      const info = store.read('access',token)
      const grant = store.grant(info?.grantId)
      if (!grant || (store.family && !validProfile(grant.profile))) throw new InvalidTokenError('Acceso no autorizado')
      return { token,clientId:grant.clientId,expiresAt:info.expiresAt,scopes:info.scopes,resource,extra:{profile:grant.profile} }
    },
    async revokeToken(client,{ token }) {
      store.transaction(()=>{
        for (const kind of ['refresh','spent_refresh','access']) {
          const grant = store.grant(store.read(kind,token)?.grantId,true)
          if (grant?.clientId===client.client_id) store.revokeGrant(grant.id)
        }
      })
    }
  }
  app.post('/approve',express.urlencoded({ extended:false, limit:'2kb',inflate:false }),(req,res)=>{
    const { ticket,pass,profile } = req.body ?? {}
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
    const key = typeof pass==='string' && pending.platform+':'+pass.trim().toLowerCase()
    const { params,clientId } = pending
    const code = store.transaction(()=>{
      const binding = key && store.read('pass',key)
      // Confirma lo indicado por el titular. Solo el código determina el permiso.
      if (!binding || (store.family && binding.profile !== profile)) return
      if (!store.read('ticket',ticket,true)) return
      store.read('pass',key,true)
      const value = secret()
      const grantId = store.approve(clientId,binding.profile,params.scopes)
      store.put('code',value,90,{ grantId,challenge:params.codeChallenge,redirect:params.redirectUri })
      return value
    })
    if (!code) {
      return formHeaders(res.status(403)).send(consent(pending.platform,ticket,demo,store.family,pending.params.scopes,
        (store.family?'Perfil o código incorrecto, caducado o utilizado. ':'Código incorrecto, caducado o utilizado. ') +
        'Pega el último generado para esta aplicación y este dominio.'))
    }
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
    verifier:provider,requiredScopes:[readScope],expectedResource:resource,
    resourceMetadataUrl:origin+'/.well-known/oauth-protected-resource/mcp'
  }))
}
