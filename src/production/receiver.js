import {createHmac} from 'node:crypto'
import {transaction} from './oauth.js'

const jidPattern=/^\d{1,70}@(s\.whatsapp\.net|lid)$/
const enabled=`l.enabled AND l.consent_at IS NOT NULL AND l.generation=$2
  AND EXISTS (SELECT 1 FROM wa.archive_info(l.profile) a WHERE a.active)
  AND EXISTS (SELECT 1 FROM wa_identity.users u WHERE u.id=l.owner_id AND u.disabled_at IS NULL)`

function rejectEvent(){throw Object.assign(Error('Evento no autorizado'),{code:'RECEIVER_DENIED'})}

export function ingestHandler({pool,secret,archive}) {
  return async(action,profile,data)=>{
    const {generation,receiver,jid,alternative,event}=data??{}
    if(!Number.isSafeInteger(generation) || generation<0 || typeof receiver!=='string' ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(receiver)) rejectEvent()
    const keys=[profile,generation,receiver]
    if(action==='begin') {
      const result=await pool.query(`UPDATE wa_control.links l SET receiver_id=$3,receiver_verified=false
        WHERE l.profile=$1 AND ${enabled}`,keys)
      if(!result.rowCount) rejectEvent()
      return
    }
    const current=`l.profile=$1 AND ${enabled} AND l.receiver_id=$3`
    if(action==='owner') {
      const ids=alternative===undefined?[jid]:[jid,alternative]
      if(ids.some(id=>typeof id!=='string'||!jidPattern.test(id)) ||
        (ids.length===2 && jid.split('@')[1]===alternative.split('@')[1])) rejectEvent()
      const pins=ids.map(id=>createHmac('sha256',secret).update('owner:'+id).digest('hex'))
      return transaction(pool,async db=>{
        const {rows:[link]}=await db.query(`SELECT phone_hash FROM wa_control.links l
          WHERE ${current} FOR UPDATE`,keys)
        if(!link) rejectEvent()
        const known=await db.query('SELECT profile,phone_hash FROM wa_control.owner_addresses WHERE phone_hash=ANY($1) OR profile=$2',[pins,profile])
        if(known.rows.some(r=>r.profile!==profile) || (link.phone_hash && !known.rows.some(r=>pins.includes(r.phone_hash))) ||
          new Set([...known.rows.map(r=>r.phone_hash),...pins]).size>2) rejectEvent()
        await db.query(`INSERT INTO wa_control.owner_addresses(phone_hash,profile)
          SELECT pin,$1 FROM unnest($2::text[]) pin ORDER BY pin ON CONFLICT DO NOTHING`,[profile,pins])
        const matches=await db.query(`SELECT 1 FROM wa_control.owner_addresses
          WHERE profile=$1 AND phone_hash=ANY($2)`,[profile,pins])
        if(matches.rowCount!==pins.length) rejectEvent()
        await db.query(`UPDATE wa_control.links SET phone_hash=coalesce(phone_hash,$2),
          receiver_verified=true WHERE profile=$1`,[profile,pins[0]])
        return {ownerId:link.phone_hash??pins[0]}
      })
    }
    if(action==='connected') {
      const result=await pool.query(`UPDATE wa_control.links l SET linked=true, linked_at=coalesce(linked_at,now())
        WHERE ${current} AND receiver_verified AND phone_hash IS NOT NULL`,keys)
      if(result.rowCount===1) return
    }
    if(action==='ingest') {
      return transaction(pool,async db=>{
        const result=await db.query(`SELECT 1 FROM wa_control.links l
          WHERE ${current} AND receiver_verified AND phone_hash IS NOT NULL FOR SHARE OF l`,keys)
        if(result.rowCount!==1) rejectEvent()
        return archive.ingest(profile,event,db)
      })
    }
    rejectEvent()
  }
}

export function coverageOf(status) {
  // Nunca se envían el QR, códigos de vinculación ni datos internos del proveedor al MCP.
  const {pending,oldest_pending_at,last_archived_at,gap_since,dropped,disconnected_at,recovered_at,interruptions}=status?.coverage??{}
  return {state:status?.state??'offline',pending,oldest_pending_at,last_archived_at,gap_since,dropped,
    disconnected_at,recovered_at,interruptions,incomplete:status?.state!=='connected' || pending!==0 || !!gap_since || !!disconnected_at}
}

export function shouldRetry(status) {
  return status.state==='offline' ||
    (status.state==='error' && ['unconfirmed','session-start-failed','outbox-failed'].includes(status.reason)) ||
    (status.state==='disconnected' && status.reason==='connection-closed')
}
