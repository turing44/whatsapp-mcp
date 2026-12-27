import { randomBytes,createHash } from 'node:crypto'
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js'
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js'
import {
  InvalidClientMetadataError, InvalidGrantError, InvalidScopeError, InvalidTargetError, InvalidTokenError
} from '@modelcontextprotocol/sdk/server/auth/errors.js'

const scopes=['whatsapp.read','offline_access']
const key=()=>randomBytes(32).toString('base64url')
const digest=s=>createHash('sha256').update(s).digest('hex')
const invalid=()=>new InvalidGrantError('Permiso no válido o caducado')
const cookie=req=>/(?:^|; *)__Host-wa-auth=([\w-]{43})(?:;|$)/.exec(req.headers.cookie || '')?.[1]
export async function audit(db,userId,profile,action) {
  await db.query('INSERT INTO wa_control.audit(actor,profile,action) VALUES($1,$2,$3)',[userId,profile,action])
}
export async function transaction(pool,run) {
  const db=await pool.connect()
  try {
    await db.query('BEGIN')
    const result=await run(db)
    await db.query('COMMIT')
    return result
  } catch(e) { await db.query('ROLLBACK'); throw e }
  finally { db.release() }
}

// No se confía en el nombre que un cliente MCP declara al registrarse.
export function allowedCallback(uri,additional=[]) {
  if(typeof uri!=='string') return false
  if (uri==='https://claude.ai/api/mcp/auth_callback' ||
    uri==='https://chatgpt.com/connector_platform_oauth_redirect' ||
    /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]+$/.test(uri)) return true
  if(!additional.includes(uri)) return false
  try {
    const url=new URL(uri)
    return !url.hash && !url.username && !url.password && (url.protocol==='https:' ||
      (url.protocol==='http:' && ['127.0.0.1','[::1]'].includes(url.hostname)))
  } catch { return false }
}

export function oauth(app,{origin,pool,callbacks=[]}) {
  const resource=new URL('/mcp',origin)
  async function put(db,kind,value,payload,ttl) {
    await db.query(`INSERT INTO wa_control.oauth(kind,digest,payload,expires)
      VALUES ($1,$2,$3,now()+$4 * interval '1 second')`,[kind,digest(value),payload,ttl])
  }
  async function read(db,kind,value,consume=false) {
    if(typeof value!=='string' || value.length>512) return
    const result=await db.query(`${consume?'DELETE':'SELECT payload'} FROM wa_control.oauth
      WHERE kind=$1 AND digest=$2 AND expires>now() ${consume?'RETURNING payload':''}`,[kind,digest(value)])
    return result.rows[0]?.payload
  }
  async function pending(req,ticket,db=pool,consume=false) {
    const data=await read(db,'ticket',ticket,consume)
    if(data?.browser===digest(cookie(req)??'') && allowedCallback(data.params.redirectUri,callbacks)) return data
  }
  async function authorize(req,actor,profile,ticket) {
    return transaction(pool,async db=>{
      const data=await pending(req,ticket,db,true)
      if(!data) throw invalid()
      const {rows:[link]}=await db.query(`SELECT revision,owner_id FROM wa_control.links
        WHERE profile=$1 AND linked AND enabled AND (owner_id=$2 OR $3) FOR SHARE`,[profile,actor.id,actor.isAdmin])
      if(!link) throw invalid()
      const {params,clientId}=data
      const code=key()
      await put(db,'code',code,{clientId,profile,actor:actor.id,revision:link.revision,
        challenge:params.codeChallenge,redirect:params.redirectUri},90)
      const redirect=new URL(params.redirectUri)
      await audit(db,actor.id,profile,(actor.id===link.owner_id?'autorizar ':'autorizar como administrador ')+redirect.host)
      redirect.searchParams.set('code',code)
      if(params.state!==undefined) redirect.searchParams.set('state',params.state)
      return redirect.href
    })
  }
  async function active(db,g) {
    if (!g?.profile) return false
    const result=await db.query(`SELECT 1 FROM wa_control.links l
      JOIN wa_identity.users u ON u.id=$2 JOIN wa_identity.users owner ON owner.id=l.owner_id
      WHERE l.profile=$1 AND l.revision=$3 AND l.enabled AND l.linked AND u.disabled_at IS NULL
      AND owner.disabled_at IS NULL AND (u.id=l.owner_id OR u.is_admin)`,[g.profile,g.actor,g.revision])
    return result.rowCount===1
  }
  function validate(target,requested) {
    if(target && target.href!==resource.href) throw new InvalidTargetError('Recurso incorrecto')
    if(requested?.some(s=>!scopes.includes(s))) throw new InvalidScopeError('Solo lectura')
  }
  async function exchange(kind,client,value,redirect) {
    return transaction(pool,async db=>{
      const g=await read(db,kind,value,true)
      if(!g || g.clientId!==client.client_id || (redirect && redirect!==g.redirect) || !await active(db,g)) throw invalid()
      const access_token=key(),refresh_token=key(),expires_in=3600
      const {clientId,profile,actor,revision}=g
      const grant={clientId,profile,actor,revision}
      await put(db,'access',access_token,{...grant,expiresAt:Math.floor(Date.now()/1000)+expires_in},expires_in)
      await put(db,'refresh',refresh_token,grant,30*86400)
      return {access_token,refresh_token,expires_in,token_type:'Bearer',scope:scopes.join(' ')}
    })
  }
  const provider={
    clientsStore:{
      async getClient(id) {
        const c=await read(pool,'client',id)
        return c?.redirect_uris.every(uri=>allowedCallback(uri,callbacks)) ? c : undefined
      },
      async registerClient(c) {
        if(!c.redirect_uris.length || c.redirect_uris.length>10 ||
          !c.redirect_uris.every(uri=>allowedCallback(uri,callbacks)) ||
          !['none','client_secret_post'].includes(c.token_endpoint_auth_method??'client_secret_post'))
          throw new InvalidClientMetadataError('Registra primero el retorno exacto de la aplicación')
        await put(pool,'client',c.client_id,c,365*86400)
        return c
      }
    },
    async authorize(client,params,res) {
      validate(params.resource,params.scopes)
      if(!allowedCallback(params.redirectUri,callbacks)) throw invalid()
      const ticket=key(),browser=cookie(res.req)??key()
      await put(pool,'ticket',ticket,{params,clientId:client.client_id,browser:digest(browser)},900)
      res.cookie('__Host-wa-auth',browser,{secure:true,httpOnly:true,sameSite:'lax',path:'/',maxAge:900000})
      res.redirect(303,'/connect?ticket='+ticket)
    },
    async challengeForAuthorizationCode(client,code) {
      const g=await read(pool,'code',code)
      if(!g || g.clientId!==client.client_id) throw invalid()
      return g.challenge
    },
    async exchangeAuthorizationCode(client,code,_verifier,redirect,target) {
      validate(target)
      return exchange('code',client,code,redirect)
    },
    async exchangeRefreshToken(client,token,requested,target) {
      validate(target,requested)
      return exchange('refresh',client,token)
    },
    async verifyAccessToken(token) {
      const g=await read(pool,'access',token)
      if(!await active(pool,g)) throw new InvalidTokenError('Acceso revocado o caducado')
      return {token,clientId:g.clientId,expiresAt:g.expiresAt,scopes,resource,extra:{profile:g.profile,actor:g.actor}}
    },
    async revokeToken(client,{token}) {
      await pool.query(`DELETE FROM wa_control.oauth WHERE kind IN ('access','refresh') AND digest=$1
        AND payload->>'clientId'=$2`,[digest(token),client.client_id])
    }
  }
  app.get('/.well-known/oauth-protected-resource',(_req,res)=>res.json({
    resource:resource.href,authorization_servers:[new URL(origin).href],scopes_supported:scopes
  }))
  app.use(mcpAuthRouter({provider,issuerUrl:new URL(origin),resourceServerUrl:resource,
    scopesSupported:scopes,clientRegistrationOptions:{clientSecretExpirySeconds:0}}))
  app.use('/mcp',requireBearerAuth({verifier:provider,expectedResource:resource,requiredScopes:['whatsapp.read'],
    resourceMetadataUrl:origin+'/.well-known/oauth-protected-resource/mcp'}))
  return {pending,authorize}
}
