import { randomBytes,createHash } from 'node:crypto'
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js'
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js'
import {
  InvalidClientMetadataError, InvalidGrantError, InvalidTargetError, InvalidTokenError
} from '@modelcontextprotocol/sdk/server/auth/errors.js'
import {accessSeconds,agreedScopes,offlineScope,persistentSeconds,readScope,scopes} from '../mcp/oauth-scopes.js'

const key=()=>randomBytes(32).toString('base64url')
const digest=s=>createHash('sha256').update(s).digest('hex')
const invalid=()=>new InvalidGrantError('Permiso no válido o caducado')
const cookie=req=>/(?:^|; *)__Host-wa-auth=([\w-]{43})(?:;|$)/.exec(req.headers.cookie || '')?.[1]
export async function audit(db,userId,profile,action) {
  await db.query('INSERT INTO wa_control.audit(actor,profile,action) VALUES($1,$2,$3)',[userId,profile,action])
}
export async function transaction(pool,run) {
  const db=await pool.connect()
  let discard=false
  try {
    await db.query('BEGIN')
    const result=await run(db)
    await db.query('COMMIT')
    return result
  } catch(error) {
    try { await db.query('ROLLBACK') } catch { discard=true }
    throw error
  } finally { db.release(discard) }
}

export async function revokeIdentityGrants(db,actor,clientId=null) {
  if(clientId) {
    await db.query(`INSERT INTO wa_control.oauth_client_revocations (actor,client_id,revoked_at)
      VALUES ($1,$2,clock_timestamp()) ON CONFLICT (actor,client_id)
      DO UPDATE SET revoked_at=excluded.revoked_at`,[actor,clientId])
  } else {
    await db.query('UPDATE wa_identity.users SET oauth_reset_at=clock_timestamp() WHERE id=$1',[actor])
  }
  await db.query(`DELETE FROM wa_control.oauth WHERE ticket_actor=$1
    AND ($2::text IS NULL OR payload->>'clientId'=$2)`,[actor,clientId])
  await db.query(`UPDATE wa_control.oauth_grants SET revoked_at=clock_timestamp()
    WHERE actor=$1 AND ($2::text IS NULL OR client_id=$2) AND revoked_at IS NULL`,[actor,clientId])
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

export function oauth(app,{origin,pool,identity,callbacks=[]}) {
  const resource=new URL('/mcp',origin)
  async function put(db,kind,value,payload,ttl,{actor=null,grant=null}={}) {
    await db.query(`INSERT INTO wa_control.oauth(kind,digest,payload,expires,ticket_actor,grant_id)
      VALUES ($1,$2,$3,least(clock_timestamp()+$4 * interval '1 second',
        (SELECT expires_at FROM wa_control.oauth_grants WHERE id=$6)),$5,$6)`,
      [kind,digest(value),payload,ttl,actor,grant])
  }
  async function readClient(value) {
    if(typeof value!=='string' || value.length>512) return
    const result=await pool.query(`SELECT payload FROM wa_control.oauth
      WHERE kind='client' AND digest=$1 AND expires>clock_timestamp()`,[digest(value)])
    return result.rows[0]?.payload
  }
  async function lockActor(db,id) {
    const {rowCount}=await db.query('SELECT id FROM wa_identity.users WHERE id=$1 AND disabled_at IS NULL FOR UPDATE',[id])
    return rowCount===1
  }
  async function ticketData(db,req,ticket,actor) {
    const browser=cookie(req)
    if(!browser || typeof ticket!=='string' || !/^[\w-]{43}$/.test(ticket)) return
    const {rows:[data]}=await db.query(`SELECT o.payload, o.ticket_actor FROM wa_control.oauth o
      LEFT JOIN wa_identity.users u ON u.id=$3
      LEFT JOIN wa_control.oauth_client_revocations r ON r.actor=u.id AND r.client_id=o.payload->>'clientId'
      WHERE o.kind='ticket' AND o.digest=$1 AND o.payload->>'browser'=$2
        AND (o.ticket_actor IS NULL OR o.ticket_actor=u.id)
        AND o.expires>clock_timestamp()
        AND (u.oauth_reset_at IS NULL OR o.issued_at>u.oauth_reset_at)
        AND (r.revoked_at IS NULL OR o.issued_at>r.revoked_at)
      ${actor?'FOR UPDATE OF o':''}`,[digest(ticket),digest(browser),actor])
    if(data && allowedCallback(data.payload.params.redirectUri,callbacks)) return data
  }
  async function pending(req,ticket) {
    const actor=await identity.user(req)
    if(!actor) return (await ticketData(pool,req,ticket,null))?.payload
    return transaction(pool,async db=>{
      if(!await lockActor(db,actor.id) || (await identity.user(req,db))?.id!==actor.id) return
      const data=await ticketData(db,req,ticket,actor.id)
      if(data && !data.ticket_actor) {
        await db.query("UPDATE wa_control.oauth SET ticket_actor=$1 WHERE kind='ticket' AND digest=$2",
          [actor.id,digest(ticket)])
      }
      return data?.payload
    })
  }
  async function availableLink(db,profile,actor) {
    const {rows:[link]}=await db.query(`SELECT l.revision,l.owner_id FROM wa_control.links l
      JOIN wa_identity.users owner ON owner.id=l.owner_id JOIN wa_identity.users u ON u.id=$2
      WHERE l.profile=$1 AND l.linked AND l.enabled AND l.consent_at IS NOT NULL AND owner.disabled_at IS NULL
        AND (l.owner_id=u.id OR u.is_admin) FOR SHARE OF l`,[profile,actor])
    return link
  }
  async function authorize(req,actor,profile,ticket) {
    return transaction(pool,async db=>{
      if(!await lockActor(db,actor.id) || (await identity.user(req,db))?.id!==actor.id) throw invalid()
      const data=(await ticketData(db,req,ticket,actor.id))?.payload
      if(!data) throw invalid()
      const link=await availableLink(db,profile,actor.id)
      if(!link) throw invalid()
      const {params,clientId}=data
      const consumed=await db.query("DELETE FROM wa_control.oauth WHERE kind='ticket' AND digest=$1 AND expires>clock_timestamp()",[digest(ticket)])
      if(!consumed.rowCount) throw invalid()
      // El cliente puede admitir refresh_token sin pedir el alcance OpenID
      // offline_access. La renovación depende de la elección explícita del titular.
      const rolling=data.canRenew===true && req.body.renew==='yes'
      if(req.body.renew!==undefined && !rolling) throw invalid()
      const granted=rolling?params.scopes:[readScope]
      const ttl=rolling?persistentSeconds:accessSeconds
      await db.query(`UPDATE wa_control.oauth_grants SET revoked_at=clock_timestamp()
        WHERE actor=$1 AND client_id=$2 AND profile=$3 AND revoked_at IS NULL`,[actor.id,clientId,profile])
      const {rows:[grant]}=await db.query(`INSERT INTO wa_control.oauth_grants
        (actor,client_id,profile,revision,redirect_uri,scopes,granted_at,expires_at,rolling)
        VALUES ($1,$2,$3,$4,$5,$6,statement_timestamp(),statement_timestamp()+$7 * interval '1 second',$8)
        RETURNING id`,[actor.id,clientId,profile,link.revision,params.redirectUri,granted,ttl,rolling])
      const code=key()
      await put(db,'code',code,{challenge:params.codeChallenge},90,{grant:grant.id})
      const redirect=new URL(params.redirectUri)
      await audit(db,actor.id,profile,(actor.id===link.owner_id?'autorizar ':'autorizar como administrador ')+redirect.host)
      redirect.searchParams.set('code',code)
      if(params.state!==undefined) redirect.searchParams.set('state',params.state)
      return redirect.href
    })
  }
  async function activeCredential(db,kind,value) {
    if(typeof value!=='string' || !/^[\w-]{43}$/.test(value)) return
    const {rows:[result]}=await db.query(`SELECT g.id,g.actor,g.profile,g.client_id,g.scopes,g.redirect_uri,g.rolling,
        o.payload, floor(extract(epoch FROM o.expires))::bigint AS expires,
        least($3,floor(extract(epoch FROM (g.expires_at-statement_timestamp()))))::integer AS lifetime
      FROM wa_control.oauth o JOIN wa_control.oauth_grants g ON o.grant_id=g.id
      JOIN wa_control.links l ON g.profile=l.profile
      JOIN wa_identity.users u ON u.id=g.actor JOIN wa_identity.users owner ON owner.id=l.owner_id
      WHERE o.kind=$1 AND o.digest=$2 AND o.expires>clock_timestamp() AND o.spent_at IS NULL
        AND g.expires_at>clock_timestamp() AND g.revoked_at IS NULL AND g.revision=l.revision
        AND l.enabled AND l.linked AND l.consent_at IS NOT NULL AND u.disabled_at IS NULL AND owner.disabled_at IS NULL
        AND (u.id=l.owner_id OR u.is_admin)`,[kind,digest(value),accessSeconds])
    return result
  }
  function validate(target) {
    if(target && target.href!==resource.href) throw new InvalidTargetError('Recurso incorrecto')
  }
  async function exchange(kind,client,value,{redirect,requested}={}) {
    return transaction(pool,async db=>{
      const hint=await activeCredential(db,kind,value)
      if(!hint || hint.client_id!==client.client_id || !await lockActor(db,hint.actor) ||
        !await availableLink(db,hint.profile,hint.actor)) throw invalid()
      const g=await activeCredential(db,kind,value)
      if(!g || g.lifetime<=0 || (redirect && redirect!==g.redirect_uri) ||
        (kind==='refresh' && !g.rolling && !g.scopes.includes(offlineScope))) throw invalid()
      const selected=agreedScopes(requested,g.scopes)
      if(kind==='refresh' && g.rolling) {
        const renewed=await db.query(`UPDATE wa_control.oauth_grants SET expires_at=clock_timestamp()+$2 * interval '1 second'
          WHERE id=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()`,[g.id,persistentSeconds])
        if(!renewed.rowCount) throw invalid()
        g.lifetime=accessSeconds
      }
      if(kind==='refresh') {
        await db.query("UPDATE wa_control.oauth SET spent_at=clock_timestamp() WHERE kind='refresh' AND digest=$1",[digest(value)])
      } else {
        await db.query("DELETE FROM wa_control.oauth WHERE kind='code' AND digest=$1",[digest(value)])
      }
      const access_token=key()
      const reply={access_token,expires_in:g.lifetime,token_type:'Bearer',scope:selected.join(' ')}
      await put(db,'access',access_token,{scopes:selected},g.lifetime,{grant:g.id})
      if(g.rolling || selected.includes(offlineScope)) {
        // Un registro en uso tampoco debe caducar al cumplir un año.
        if(g.rolling) await db.query(`UPDATE wa_control.oauth SET expires=clock_timestamp()+interval '365 days'
          WHERE kind='client' AND digest=$1 AND expires>clock_timestamp()`,[digest(g.client_id)])
        reply.refresh_token=key()
        await put(db,'refresh',reply.refresh_token,{},persistentSeconds,{grant:g.id})
      }
      return reply
    })
  }
  const provider={
    clientsStore:{
      async getClient(id) {
        const c=await readClient(id)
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
      validate(params.resource)
      const selected=agreedScopes(params.scopes?.length?params.scopes:[readScope])
      if(!allowedCallback(params.redirectUri,callbacks)) throw invalid()
      const ticket=key(),browser=cookie(res.req)??key()
      await transaction(pool,async db=>{
        let actor=await identity.user(res.req,db)
        if(actor) {
          if(!await lockActor(db,actor.id)) throw invalid()
          actor=await identity.user(res.req,db)
          if(!actor) throw invalid()
        }
        const canRenew=client.grant_types?.includes('refresh_token') || selected.includes(offlineScope)
        await put(db,'ticket',ticket,{canRenew,params:{...params,scopes:selected},clientId:client.client_id,
          browser:digest(browser)},900,{actor:actor?.id})
      })
      res.cookie('__Host-wa-auth',browser,{secure:true,httpOnly:true,sameSite:'lax',path:'/',maxAge:900000})
      res.redirect(303,'/connect?ticket='+ticket)
    },
    async challengeForAuthorizationCode(client,code) {
      const g=await activeCredential(pool,'code',code)
      if(!g || g.client_id!==client.client_id) throw invalid()
      return g.payload.challenge
    },
    async exchangeAuthorizationCode(client,code,_verifier,redirect,target) {
      validate(target)
      return exchange('code',client,code,{redirect})
    },
    async exchangeRefreshToken(client,token,requested,target) {
      validate(target)
      return exchange('refresh',client,token,{requested})
    },
    async verifyAccessToken(token) {
      const g=await activeCredential(pool,'access',token)
      if(!g) throw new InvalidTokenError('Acceso revocado o caducado')
      return {token,clientId:g.client_id,expiresAt:Number(g.expires),scopes:g.payload.scopes,
        resource,extra:{profile:g.profile,actor:g.actor}}
    },
    async revokeToken(client,{token}) {
      if(!/^[\w-]{43}$/.test(token)) return
      await transaction(pool,async db=>{
        const {rows:[g]}=await db.query(`SELECT g.id,g.actor FROM wa_control.oauth o
          JOIN wa_control.oauth_grants g ON o.grant_id=g.id
          WHERE o.kind IN ('access','refresh') AND o.digest=$1 AND g.client_id=$2`,
          [digest(token),client.client_id])
        if(!g || !await lockActor(db,g.actor)) return
        await db.query('UPDATE wa_control.oauth_grants SET revoked_at=clock_timestamp() WHERE id=$1 AND revoked_at IS NULL',[g.id])
      })
    }
  }
  app.get('/.well-known/oauth-protected-resource',(_req,res)=>res.json({
    resource:resource.href,authorization_servers:[new URL(origin).href],scopes_supported:scopes
  }))
  app.use(mcpAuthRouter({provider,issuerUrl:new URL(origin),resourceServerUrl:resource,
    scopesSupported:scopes,clientRegistrationOptions:{clientSecretExpirySeconds:0}}))
  app.use('/mcp',requireBearerAuth({verifier:provider,expectedResource:resource,requiredScopes:[readScope],
    resourceMetadataUrl:origin+'/.well-known/oauth-protected-resource/mcp'}))
  return {pending,authorize}
}
