import {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
import {chmodSync,closeSync,constants,openSync} from 'node:fs'
import {join} from 'node:path'

const ownerKey=jid=>createHash('sha256').update(jid).digest('hex')
const iso=ms=>ms==null?null:new Date(ms).toISOString()

// El archivo pertenece al perfil, no a las credenciales de un dispositivo.
// La clave del titular evita reentregar datos antes de verificar la identidad.
export function openOutbox(directory,{now=Date.now,maxRows=2000,maxBytes=8*1024*1024}={}) {
  const path=join(directory,'outbox.sqlite')
  closeSync(openSync(path,constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW,0o600))
  chmodSync(path,0o600)
  const db=new DatabaseSync(path)
  try {
    db.exec(`PRAGMA busy_timeout=3000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS pending (
        id INTEGER PRIMARY KEY AUTOINCREMENT, holder TEXT NOT NULL, queued INTEGER NOT NULL,
        payload TEXT NOT NULL, bytes INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS pending_size ON pending(queued,bytes);
      CREATE TABLE IF NOT EXISTS health (
        id INTEGER PRIMARY KEY CHECK(id=1), generation INTEGER NOT NULL DEFAULT 0,
        ack INTEGER, gap INTEGER, dropped INTEGER NOT NULL DEFAULT 0,
        disconnected INTEGER, recovered INTEGER, active INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS interruptions (started INTEGER PRIMARY KEY, ended INTEGER);
      INSERT OR IGNORE INTO health(id) VALUES(1);`)
    const stats=db.prepare('SELECT count(*) AS n,coalesce(sum(bytes),0) AS bytes,min(queued) AS oldest FROM pending')
    const health=db.prepare('SELECT * FROM health WHERE id=1')
    const add=db.prepare('INSERT INTO pending(holder,queued,payload,bytes) VALUES(?,?,?,?)')
    const head=db.prepare('SELECT id,holder,payload FROM pending ORDER BY id LIMIT 1')
    const remove=db.prepare('DELETE FROM pending WHERE id=?')
    const lost=db.prepare('UPDATE health SET gap=coalesce(gap,?),dropped=dropped+?')
    const ack=db.prepare('UPDATE health SET ack=?')
    const expire=db.prepare('DELETE FROM pending WHERE queued<=?')
    function atomic(fn) {
      db.exec('BEGIN IMMEDIATE')
      try {const value=fn(); db.exec('COMMIT'); return value}
      catch(e) {db.exec('ROLLBACK');throw e}
    }
    function prune() {
      const oldest=stats.get().oldest
      const cutoff=now()-86400000
      if(oldest!=null && oldest<=cutoff) atomic(()=>lost.run(oldest,expire.run(cutoff).changes))
    }
    function interrupt() {
      const row=health.get()
      if(row.recovered==null && row.ack==null) return
      if(row.disconnected!=null && row.recovered<row.disconnected) return
      const start=now()
      db.prepare('UPDATE health SET disconnected=?').run(start)
      db.prepare('INSERT OR IGNORE INTO interruptions(started) VALUES(?)').run(start)
      db.exec('DELETE FROM interruptions WHERE started NOT IN (SELECT started FROM interruptions ORDER BY started DESC LIMIT 16)')
    }
    prune()
    return {
      get generation(){return health.get().generation},
      setGeneration(n){db.prepare('UPDATE health SET generation=?').run(n)},
      start(){
        // Un fin abrupto deja active=1. La última entrega es el límite conservador.
        db.prepare(`UPDATE health SET disconnected=CASE WHEN active=1 THEN coalesce(ack,disconnected,?) ELSE disconnected END,
          gap=CASE WHEN active=1 THEN coalesce(gap,ack,disconnected,?) ELSE gap END,active=1`).run(now(),now())
      },
      connected(){atomic(()=>{
        const end=now()
        db.prepare('UPDATE health SET recovered=?').run(end)
        db.prepare('UPDATE interruptions SET ended=? WHERE ended IS NULL').run(end)
      })},
      disconnected(){atomic(interrupt)},
      stop(){atomic(()=>{interrupt();db.exec('UPDATE health SET active=0')})},
      markLoss(count=1){lost.run(now(),count)},
      push(jid,event){
        const payload=JSON.stringify(event)
        const bytes=Buffer.byteLength(payload)
        const totals=stats.get()
        if(totals.n>=maxRows || totals.bytes+bytes>maxBytes) {
          lost.run(now(),1)
          return false
        }
        add.run(ownerKey(jid),now(),payload,bytes)
        return true
      },
      next(jids){
        const first=head.get()
        if(!first) return null
        if(!jids.some(jid=>jid && ownerKey(jid)===first.holder)) throw Error('Identidad pendiente de verificar')
        return {id:first.id,event:JSON.parse(first.payload)}
      },
      confirm(id){
        atomic(()=>{
          if(remove.run(id).changes!==1) throw Error('Entrega desconocida')
          ack.run(now())
        })
      },
      status(){
        const h=health.get(),q=stats.get()
        const interruptions=db.prepare('SELECT * FROM interruptions ORDER BY started DESC').all()
          .map(({started,ended})=>({from:iso(started),to:iso(ended)}))
        return {interruptions,pending:q.n,oldest_pending_at:iso(q.oldest),last_archived_at:iso(h.ack),
          gap_since:iso(h.gap),dropped:h.dropped,disconnected_at:iso(h.disconnected),recovered_at:iso(h.recovered)}
      },
      prune,
      close(){db.close()}
    }
  } catch(e) {db.close();throw e}
}
