import { check } from '../archive.js'

// Los bloques conservan la cronología de cada chat y repiten las referencias
// necesarias al cambiar de página. Ningún texto se interpreta como delimitador.
function pack(rows, count) {
  const groups = new Map()
  const authors = new Map()
  for (let i=0; i<count; i++) {
    const row = rows[i]
    let group = groups.get(row.chat)
    if (!group) {
      group = { chat: row.chat, chat_name: row.chat_name, is_group: row.is_group, authors: {}, days: {} }
      groups.set(row.chat, group)
      authors.set(row.chat, new Map())
    }
    const keys = authors.get(row.chat)
    if (!keys.has(row.author_id)) {
      const key = row.from_me ? 'Yo' : 'A' + (keys.size + 1)
      keys.set(row.author_id,key)
      group.authors[key] = { author_id:row.author_id, name:row.author, from_me:row.from_me }
    }
    const message = [row.time, keys.get(row.author_id), row.text]
    if (row.deleted || row.truncated) message.push({
      ...(row.deleted ? { deleted: true } : {}),
      ...(row.truncated ? { id: row.id, next_start: 1600 } : {})
    })
    const day = group.days[row.day] ??= []
    day.push(message)
  }
  return [...groups.values()]
}

export function digestPage(rows, limit) {
  let count = Math.min(rows.length,limit)
  let results = pack(rows,count)
  // Limitar también los bytes. Una página corta por textos largos debe
  // continuar desde la última fila entregada, no desde el límite de SQL.
  const fits = value => Buffer.byteLength(JSON.stringify(value)) <= 24 * 1024
  if (!fits(results)) {
    let high = count
    count = 1
    results = pack(rows,count)
    while (high-count>1) {
      const mid = Math.floor((count+high)/2)
      const candidate = pack(rows,mid)
      if (fits(candidate)) {
        count = mid
        results = candidate
      } else high = mid
    }
  }
  return { results, count }
}

export function digestDates(today, {period,from,to}) {
  if (from || to) {
    check(from && to && !period, 'Usa from y to juntos, sin period.')
    return {from,to}
  }
  // today es la fecha local calculada por PostgreSQL. Restar días de calendario,
  // no horas del reloj local, para respetar los cambios de hora.
  const ago = days => new Date(Date.parse(today)-days*86400000).toISOString().slice(0,10)
  if (period==='yesterday') return {from:ago(1),to:ago(1)}
  return {from:period==='last_7_days'?ago(6):today,to:today}
}

export async function resolveName(db, name, group) {
  const { rows } = await db.query(`
    WITH names AS (
      SELECT c.alias AS chat, coalesce(n.saved_name,c.display_name) AS chat_name,c.is_group
      FROM wa.chats c LEFT JOIN wa.contact_names n
        ON n.account_id=c.account_id AND n.alias=c.alias AND NOT c.is_group
      WHERE ($2::boolean IS NULL OR c.is_group=$2)
    ), matches AS (
      SELECT *, lower(wa.unaccent(chat_name))=lower(wa.unaccent($1)) AS exact
      FROM names WHERE strpos(lower(wa.unaccent(chat_name)),lower(wa.unaccent($1)))>0
    ) SELECT * FROM matches ORDER BY exact DESC,chat LIMIT 21
  `,[name,group])
  check(rows.length, 'No hay un chat autorizado con ese nombre. Comprueba el nombre con list_chats.')
  if (rows.length === 1 || (rows[0].exact && !rows[1].exact)) return { chat: rows[0].chat }
  return { choices: rows.slice(0,20).map(({exact,...chat})=>chat), more_choices: rows.length>20,
    warning: 'Varios chats coinciden. Aclara cuál se desea y usa chat en lugar de name.' }
}
