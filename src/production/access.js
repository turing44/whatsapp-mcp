import { fileURLToPath } from 'node:url'
import { html, hidden } from './identity-views.js'
import { form, render } from './views.js'
import { audit, transaction } from './oauth.js'

export const accessScript = fileURLToPath(new URL('./access-client.js', import.meta.url))
const categories = { direct: 'Chat individual', group: 'Grupo', participant: 'Participante' }

function accessPage({ link, csrf }, { entries, version }, saved) {
  const order = new Intl.Collator('es', { sensitivity: 'base' })
  entries.sort((a,b) => a.allowed - b.allowed ||
    Number(a.category === 'participant') - Number(b.category === 'participant') ||
    order.compare(a.label || '', b.label || '') || order.compare(a.alias,b.alias))
  const list = entries.map(({alias,label,category,author,sample,allowed}) => {
    const details = [categories[category], sample, author !== label && author, '#' + alias.slice(-6)]
    return `<label class="entry" data-category="${category}">
      <input type="checkbox" value="${html(alias)}" ${allowed ? 'checked' : ''}>
      <span><bdi>${html(label || 'Sin nombre')}</bdi><small>${details.filter(Boolean).map(s => '<bdi>'+html(s)+'</bdi>').join(' · ')}</small></span></label>`
  }).join('')
  return render('Acceso a contactos', `<section class="card">
    <a href="/">← Mis cuentas</a><h1>Acceso a contactos</h1><strong>${html(link.label)}</strong>
    ${saved ? '<p class="status" role="status">Cambios guardados. Se aplican desde la próxima consulta MCP.</p>' : ''}
    <p>Desmarca a una persona para ocultar el chat completo y sus mensajes en grupos. Desmarca un grupo para ocultar solo ese grupo.</p>
    <details><summary>Qué pueden ver los asistentes</summary>
    <p>Se aplica a todos los asistentes, incluido el acceso del administrador. Aparecen los chats y participantes que conocemos. Los nuevos se permiten por defecto.</p>
    <p>Se sigue archivando el texto. Al volver a marcar una casilla, el historial conservado estará disponible. Las menciones de terceros y los textos que ya recibió el asistente pueden seguir visibles.</p></details>
    ${entries.length ? `<label>Buscar por nombre, grupo o referencia<input id="find" type="search" autocomplete="off"></label>
      <select id="filter" aria-label="Mostrar"><option value="all">Todos</option><option value="hidden">Sin acceso</option>
      <option value="direct">Chats individuales</option><option value="group">Grupos</option><option value="participant">Otros participantes</option></select>
      <small id="total" role="status"></small><p id="empty" hidden>Sin resultados con este filtro.</p>
      <noscript>Activa JavaScript para modificar los permisos.</noscript>
      ${form('/access',csrf,'',link.profile,hidden('version',version)+hidden('changes','')+list+
        '<div class="save"><button disabled>Guardar cambios</button></div>')}
      <script src="/access.js" defer></script>` : '<p>Aún no hay conversaciones en este archivo.</p>'}
    </section>`)
}

export function accessRoutes(router,pool,fail) {
  router.get('/access', async (req,res) => {
    const { link, actor } = req.ctx
    const { rows: [{ list }] } = await pool.query('SELECT wa.access_list($1,$2) AS list',[link.profile,actor.id])
    if (!list) return fail(res,'Cuenta no disponible.',404)
    res.send(accessPage(req.ctx,list,req.query.saved === '1'))
  })
  router.post('/access', async (req,res) => {
    const { link, actor } = req.ctx
    const { version, changes } = req.body
    const invalid = () => fail(res,'Revisa la selección y vuelve a intentarlo.')
    if (typeof version !== 'string' || !/^\d{1,18}$/.test(version) || typeof changes !== 'string') return invalid()
    let patch
    try { patch = JSON.parse(changes) } catch { return invalid() }
    if (!Array.isArray(patch) || !patch.length) return invalid()
    const allow = [], hide = [], seen = new Set()
    for (const item of patch) {
      if (!Array.isArray(item) || item.length !== 2) return invalid()
      const [alias,allowed] = item
      if (typeof allowed !== 'boolean' || typeof alias !== 'string' ||
          !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(alias) || seen.has(alias)) return invalid()
      seen.add(alias)
      if (allowed) allow.push(alias)
      else hide.push(alias)
    }
    const saved = await transaction(pool,async db => {
      const { rows: [{ ok }] } = await db.query('SELECT wa.change_access($1,$2,$3,$4,$5) AS ok',
        [link.profile,actor.id,version,allow,hide])
      if (ok) await audit(db,actor.id,link.profile,'actualizar acceso a contactos')
      return ok
    })
    if (!saved) return fail(res,'La lista ha cambiado. Abre otra vez el acceso a contactos para revisar la selección.',409)
    res.redirect(303,'/access?profile='+encodeURIComponent(link.profile)+'&saved=1')
  })
}
