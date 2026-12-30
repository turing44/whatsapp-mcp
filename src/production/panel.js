import {accessRoutes,accessScript} from './access.js'
import {coverageOf} from './receiver.js'
import {randomBytes} from 'node:crypto'
import express from 'express'
import QRCode from 'qrcode'
import {html} from './identity-views.js'
import {audit,transaction} from './oauth.js'
import {render,notice,noticeVersion,consent,form,pairView,confirmRestart} from './views.js'

const panelUrl=t=>t?'/connect?ticket='+encodeURIComponent(t):'/'
const pairUrl=(t,p)=>'/pair?'+new URLSearchParams({ticket:t,profile:p})
function fail(res,msg,status=400) {
  return res.status(status).send(render('Comprueba la conexión',`<section class="card"><h1>Comprueba la conexión</h1>
    <p class="error">${html(msg)}</p><a href="/">Volver al panel</a></section>`))
}
export function panel(app,{identity,pool,archive,origin,bridge},auth) {
  const codes=new Map()
  const labels={connected:'Conectado',qr:'Falta escanear el QR',offline:'Sin conexión',logged_out:'Sesión cerrada',error:'Revisar sesión',connecting:'Conectando',disconnected:'Reconectando'}
  app.get('/refresh.js',(_req,res)=>res.type('js').send(`
    setInterval(()=>{
      if (!document.hidden && !document.querySelector('details[open]') && !['INPUT','BUTTON'].includes(document.activeElement.tagName))
        location.replace(location.href)
    }, 3500)`))
  app.get('/access.js',(_req,res)=>res.sendFile(accessScript,{lastModified:false}))
  const router=express.Router()
  router.use('/access',express.urlencoded({extended:false,limit:'512kb',parameterLimit:8,inflate:false}))
  router.use(express.urlencoded({extended:false,limit:'5kb',inflate:false}))
  router.use(async(req,res,next)=>{
    const posted=req.method==='POST'
    const ticket=(posted?req.body:req.query)?.ticket??''
    if(typeof ticket!=='string' || (ticket && !/^[\w-]{43}$/.test(ticket))) return fail(res,'Solicitud incorrecta.')
    const pending=ticket?await auth.pending(req,ticket):null
    if((ticket || req.path==='/approve' || req.path==='/connect') && !pending)
      return fail(res,'El enlace ha caducado o se abrió en otro navegador. Reinicia la conexión desde tu aplicación.',403)
    const actor=await identity.user(req)
    if(!actor) {
      if(!posted && !ticket && req.path==='/') return res.send(render('Archivo familiar',
        `<section class="card"><h1>Tus conversaciones en tu asistente</h1><p>Conecta tu WhatsApp mediante un dispositivo vinculado. Solo para personas invitadas.</p>
        <a class="button" href="/login">Iniciar sesión</a><hr><p class="muted">Dirección para añadir el servidor MCP con OAuth</p><code>${html(origin)}/mcp</code></section>`))
      return res.redirect(303,'/login?next='+encodeURIComponent(panelUrl(ticket)))
    }
    if(posted && (req.headers.origin!==origin || !identity.verifyCsrf(req))) return fail(res,'Recarga la página para continuar.',403)
    const csrf=identity.csrf(req,res)
    req.ctx={actor,pending,ticket,csrf,make:(action,profile,body)=>form(action,csrf,ticket,profile,body)}
    next()
  })
  router.get(['/','/connect'],async(req,res)=>{
    const {actor,csrf,make,ticket,pending}=req.ctx
    const duration=pending?.canRenew
      ?'Si mantienes la conexión, la aplicación puede renovar el acceso automáticamente. El permiso caduca tras 30 días sin renovar. Puedes revocarlo cuando quieras. Si desmarcas la casilla, el acceso dura una hora.'
      :'El permiso durará hasta una hora y no se podrá renovar.'
    const renew=pending?.canRenew?'<label><input type="checkbox" name="renew" value="yes" checked>Mantener la conexión</label>':''
    const target=pending?new URL(pending.params.redirectUri).host:''
    const {rows}=await pool.query(`SELECT l.*,u.email FROM wa_control.links l JOIN wa_identity.users u ON l.owner_id=u.id
      WHERE u.disabled_at IS NULL AND (l.owner_id=$1 OR ($2 AND l.linked)) ORDER BY (l.owner_id=$1) DESC,l.created_at`,[actor.id,actor.isAdmin])
    const sessions=target?[]:(await pool.query(`SELECT g.profile,g.redirect_uri,g.rolling,g.expires_at,
      (SELECT max(o.spent_at) FROM wa_control.oauth o WHERE o.grant_id=g.id AND o.kind='refresh') AS refreshed,
      EXISTS (SELECT FROM wa_control.oauth o WHERE o.grant_id=g.id AND o.kind='refresh'
        AND o.spent_at IS NULL AND o.expires>now()) AS renewable
      FROM wa_control.oauth_grants g WHERE g.actor=$1 AND g.revoked_at IS NULL AND g.expires_at>now()
      AND EXISTS (SELECT FROM wa_control.oauth o WHERE o.grant_id=g.id AND o.kind IN ('access','refresh')
        AND o.spent_at IS NULL AND o.expires>now()) ORDER BY g.granted_at DESC`,[actor.id])).rows
    const stamp=d=>d.toISOString().slice(0,16).replace('T',' ')+' UTC'
    const cards=await Promise.all(rows.map(async l=>{
      const owned=actor.id===l.owner_id
      const receiver=owned && l.enabled ? await bridge('status',l.profile).catch(()=>null):null
      const {state:status,pending:queued,gap_since,last_archived_at,disconnected_at,recovered_at}=coverageOf(receiver)
      const coverage=l.enabled && owned ? [
        queued?'<p role="status">Pendientes de archivar: '+queued+'</p>':'',
        gap_since?'<p class="error">Puede faltar historial desde '+html(gap_since)+'.</p>':'',
        disconnected_at?'<p>Última interrupción desde '+html(disconnected_at)+
          (recovered_at>disconnected_at?' hasta '+html(recovered_at):'')+'. Puede faltar historial.</p>':'',
        last_archived_at?'<small>Última escritura confirmada · '+html(last_archived_at)+'</small>':''
      ].join(''):''
      const controls=(path,body)=>make(path,l.profile,body)
      const grant=target && l.linked && l.enabled?
        controls('/approve',renew+`<button>Autorizar lectura en ${html(target)}</button>`):''
      const connections=sessions.filter(s=>s.profile===l.profile).map(s=>
        '<p><b>'+html(new URL(s.redirect_uri).host)+'</b> · '+
        (s.renewable?(s.rolling?'Renovación automática':'Renovación limitada'):'Sin renovación')+
        '<small style="display:block">'+(s.refreshed?'Última renovación '+stamp(s.refreshed)+'<br>':'')+
        (s.rolling?'Caduca sin renovar el ':'Caduca el ')+stamp(s.expires_at)+'</small></p>').join('')
      if(!owned) return `<section class="card"><small>Cuenta administrada · ${html(l.email)}</small><h2>${html(l.label)}</h2>
        ${connections}${grant||'<p class="muted">Para consultar usa tu cliente MCP. El acceso del administrador queda registrado.</p>'}
        ${controls('/withdraw','<button class="secondary">Revocar accesos MCP</button>')}</section>`
      return `<section class="card"><div class="row"><h2>${html(l.label)}</h2>
        <span class="status">${l.enabled?labels[status]??'Pendiente':'En pausa'}</span></div>
        ${coverage}${connections}${grant}
        ${!target && l.linked?'<a class="button secondary" href="/access?profile='+html(l.profile)+'">Acceso a contactos</a>':''}
        ${!l.enabled?controls('/resume',(l.consent_at?'':notice()+consent)+'<button>Reanudar conexión</button>'):
        (!l.linked || ['offline','qr','error','logged_out'].includes(status))?
          controls('/resume','<button>Vincular WhatsApp</button>'):''}
        ${!target && l.linked && l.enabled && status==='connected'?controls('/contacts',
          '<button class="secondary">Actualizar nombres de la agenda</button><small>WhatsApp puede compartir los nombres que guardaste. Solo se conservan los de tus conversaciones. Serán visibles al consultar por MCP.</small>'):''}
        <details><summary>Privacidad y conexión</summary>
          <p>Se archivan todos los chats de texto compatibles, incluidos los mensajes marcados como eliminados. El administrador puede volver a autorizar la consulta por MCP. Para bloquear el acceso al archivo, pausa la conexión.</p>
          ${controls('/retention',`<label>Días de conservación<input type="number" min="1" max="3650" required name="days" value="${l.retention}"></label>
          <button class="secondary">Guardar plazo</button><small>Al reducir el plazo se eliminará el historial más antiguo en la siguiente limpieza.</small>`)}
          ${controls('/withdraw','<button class="secondary">Revocar accesos MCP</button>')}
          ${l.enabled?controls('/pause','<button class="secondary">Pausar y revocar accesos</button>'):''}
          ${l.linked && l.enabled?controls('/restart',confirmRestart+'<button class="secondary">Volver a vincular</button>'):''}
        </details></section>`
    }))
    const ownCount=rows.filter(l=>l.owner_id===actor.id).length
    const pair=make('/link','',`<label>Nombre de esta cuenta<input required maxlength="48" name="label" value="${ownCount?'':'Personal'}" placeholder="Trabajo"></label>${notice()}${consent}<button>Vincular WhatsApp</button>`)
    const admin=actor.isAdmin && !target?`<section class="card"><h2>Invitar a una persona</h2>${make('/invite-user','',
      '<label>Correo electrónico<input name="email" type="email" required></label><button class="secondary">Crear invitación privada</button>')}</section>`:''
    const events=await pool.query(`SELECT a.at,a.action,l.label FROM wa_control.audit a JOIN wa_control.links l USING(profile)
      WHERE l.owner_id=$1 AND a.action LIKE 'autorizar%' ORDER BY a.at DESC LIMIT 10`,[actor.id])
    res.send(render('Mis cuentas',`<section class="card"><small>${html(actor.email)}</small><h1>${target?'Conectar con '+html(target):'Mis cuentas'}</h1>
      ${target?'<p>Autoriza una cuenta para que esta aplicación pueda leer el historial y los mensajes futuros de los chats permitidos, incluidos los marcados como eliminados. No podrá enviar mensajes. '+duration+'</p>':
        '<code>'+html(origin)+'/mcp</code>'}</section>
      ${!ownCount?'<section class="card">'+pair+'</section>':''}
      ${cards.join('')}
      ${ownCount?'<section class="card"><details><summary>Añadir otro WhatsApp</summary>'+pair+'</details></section>':''}
      ${admin}
      ${events.rowCount?'<details class="card"><summary>Autorizaciones recientes</summary>'+events.rows.map(e=>'<p>'+html(e.at.toISOString().slice(0,16).replace('T',' ')+' UTC · '+e.label+' · '+e.action)+'</p>').join('')+'</details>':''}
      <a href="/security">Seguridad de la cuenta</a>${form('/logout',csrf,'','','<button class="secondary">Cerrar sesión</button>')}`))
  })
  router.post('/invite-user',async(req,res)=>{
    if(!req.ctx.actor.isAdmin) return fail(res,'Requiere administrador.',403)
    const url=await identity.invite(req.body.email)
    res.send(render('Invitación',`<section class="card"><h1>Invitación privada</h1>
      <p>Comparte este enlace únicamente con la persona invitada. Caduca en 48 horas.</p>
      <code>${html(url)}</code><hr><a href="/">Volver</a></section>`))
  })
  router.post('/link',async(req,res)=>{
    const {actor,ticket}=req.ctx
    const label=typeof req.body.label==='string'?req.body.label.trim():''
    if(req.body.consent!=='yes'||!label||label.length>48) return fail(res,'Revisa el nombre y las condiciones.')
    const profile='p'+randomBytes(11).toString('hex')
    const {rowCount}=await transaction(pool,async db=>{
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',[actor.id])
      const created=await db.query(`INSERT INTO wa_control.links(profile,owner_id,label,consent_at,notice_version)
        SELECT $1,$2,$3,now(),$4 FROM wa_control.links WHERE owner_id=$2
        HAVING count(*) FILTER(WHERE NOT linked)<5 AND count(*)<50
        ON CONFLICT DO NOTHING`,[profile,actor.id,label,noticeVersion])
      if(created.rowCount) await audit(db,actor.id,profile,'aceptar archivo')
      return created
    })
    if(!rowCount) return fail(res,'Ese nombre ya existe o hay demasiadas cuentas. Reanuda una vinculación pendiente desde el panel.')
    await archive.provision(profile,'Europe/Dublin')
    await bridge('start',profile,{generation:0})
    res.redirect(303,pairUrl(ticket,profile))
  })
  router.use(async(req,res,next)=>{
    const profile=(req.method==='POST'?req.body:req.query).profile
    if(typeof profile!=='string') return fail(res,'Cuenta no disponible.',404)
    const {actor}=req.ctx
    const admin=actor.isAdmin && ['/approve','/withdraw'].includes(req.path)
    const {rows:[link]}=await pool.query('SELECT * FROM wa_control.links WHERE profile=$1 AND (owner_id=$2 OR $3)',[profile,actor.id,admin])
    if(!link) return fail(res,'Cuenta no disponible.',404)
    req.ctx.link=link
    next()
  })
  accessRoutes(router,pool,fail)
  router.post('/contacts',async(req,res)=>{
    const {link,actor}=req.ctx
    if(actor.id!==link.owner_id || !link.enabled || !link.linked || !link.consent_at)
      return fail(res,'La cuenta no está disponible.',403)
    const result=await bridge('contacts',link.profile,{generation:link.generation}).catch(()=>null)
    if(!Number.isInteger(result?.updated)) return fail(res,'No se pudo actualizar la agenda. Comprueba la conexión y espera un minuto antes de reintentar.',503)
    res.send(render('Agenda',`<section class="card"><h1>Agenda revisada</h1>
      <p>${result.updated===0?'No se encontraron cambios para tus conversaciones.':'Nombres actualizados en el archivo · '+result.updated}</p>
      <p>Los cambios aparecerán en tu próxima consulta al asistente.</p><a href="/">Volver al panel</a></section>`))
  })
  router.post('/approve',async(req,res)=>{
    const {actor,link,ticket}=req.ctx
    try { res.redirect(303,await auth.authorize(req,actor,link.profile,ticket)) }
    catch(error) {
      if(error.errorCode==='invalid_grant') return fail(res,'Permiso caducado o revocado. Vuelve a conectar desde tu aplicación.',403)
      throw error
    }
  })
  router.get('/pair',async(req,res)=>{
    const {ticket,make,link:l}=req.ctx
    if(!l.enabled) return res.redirect(303,panelUrl(ticket))
    const active=await bridge('status',l.profile)
    const status=active.generation===l.generation?active:{state:'offline'}
    const {qr}=status
    const state=status.state==='disconnected' && status.reason?'error':status.state
    if(state==='connected') {
      codes.delete(l.profile)
      return res.redirect(303,panelUrl(ticket))
    }
    const pair=codes.get(l.profile)
    const code=pair?.generation===l.generation && pair.expires>Date.now() && state==='qr'?pair.code:null
    res.send(pairView({name:l.label,state,linked:l.linked,qr:qr&&!code?await QRCode.toDataURL(qr,{width:440,margin:3}):null,
      code,formFor:(a,b)=>make(a,l.profile,b),back:panelUrl(ticket)}))
  })
  router.post('/pair-code',async(req,res)=>{
    const {ticket,link:l}=req.ctx
    if(!l.enabled || typeof req.body.phone!=='string') return fail(res,'Revisa el número.')
    const phone=req.body.phone.replace(/[\s()-]/g,'')
    if(!/^\+?[1-9]\d{6,14}$/.test(phone)) return fail(res,'Incluye el prefijo internacional.')
    try {
      const {code}=await bridge('code',l.profile,{phone,generation:l.generation})
      const entry={code,generation:l.generation,expires:Date.now()+90000}
      codes.set(l.profile,entry)
      setTimeout(()=>{if(codes.get(l.profile)===entry) codes.delete(l.profile)},90000).unref()
    } catch { return fail(res,'No se ha podido generar el código. Espera un minuto y vuelve a intentarlo con un QR activo.') }
    res.redirect(303,pairUrl(ticket,l.profile))
  })
  router.post(['/pause','/withdraw','/resume','/restart','/retention'],async(req,res)=>{
    const {ticket,link:l,actor}=req.ctx
    const action=req.path.slice(1)
    if(action==='retention') {
      const days=Number(req.body.days)
      if(!Number.isInteger(days)||days<1||days>3650) return fail(res,'Indica entre 1 y 3650 días.')
      await archive.setRetention(l.profile,days)
      await audit(pool,actor.id,l.profile,action)
    } else {
      const confirmed=req.body.confirm==='yes'
      if(action==='restart' && l.linked && !confirmed) return fail(res,'Confirma el cambio de sesión desde el panel.')
      const accept=!l.consent_at && action==='resume' && req.body.consent==='yes'
      if(!l.consent_at && ['resume','restart'].includes(action) && !accept)
        return fail(res,'Para reanudar, revisa y acepta las condiciones.')
      const updated=await transaction(pool,async db=>{
        const {rows:[result]}=await db.query(`UPDATE wa_control.links SET
          revision=revision+CASE WHEN $2='resume' THEN 0 ELSE 1 END,
          enabled=CASE WHEN $2='withdraw' THEN enabled ELSE $2<>'pause' END,
          linked=CASE WHEN $2='restart' THEN false ELSE linked END,
          generation=generation+CASE WHEN $2='restart' THEN 1 ELSE 0 END,
          receiver_id=CASE WHEN $2 IN ('restart','pause') THEN NULL ELSE receiver_id END,
          receiver_verified=CASE WHEN $2 IN ('restart','pause') THEN false ELSE receiver_verified END,
          consent_at=CASE WHEN $5 THEN coalesce(consent_at,now()) ELSE consent_at END,
          notice_version=CASE WHEN $5 THEN $6 ELSE notice_version END
          WHERE profile=$1 AND generation=$3 AND ($2<>'restart' OR NOT linked OR $4)
          AND ($2<>'pause' OR receiver_id IS NOT DISTINCT FROM $7)
          AND ($2 NOT IN ('resume','restart') OR NOT EXISTS
            (SELECT 1 FROM wa.archive_info($1) a WHERE a.active=false))
          RETURNING generation`,[l.profile,action,l.generation,confirmed,accept,noticeVersion,l.receiver_id])
        if(result) {
          if(accept) await audit(db,actor.id,l.profile,'aceptar archivo')
          await audit(db,actor.id,l.profile,action)
        }
        return result
      })
      if(!updated) return fail(res,'La sesión ha cambiado. Recarga el panel.',409)
      if(['pause','restart'].includes(action)) codes.delete(l.profile)
      if(action==='pause' && l.receiver_id) await bridge('stop',l.profile,{receiver:l.receiver_id})
      if(['resume','restart'].includes(action)) {
        await archive.provision(l.profile,'Europe/Dublin')
        await bridge(action==='restart'?'reset':'start',l.profile,updated)
      }
    }
    res.redirect(303,['resume','restart'].includes(action)?pairUrl(ticket,l.profile):panelUrl(ticket))
  })
  const paths=new Set(['/','/access','/contacts','/connect','/pair','/pair-code','/invite-user','/link','/approve','/pause','/withdraw','/resume','/restart','/retention'])
  app.use((req,res,next)=>paths.has(req.path)?router(req,res,next):next())
}
