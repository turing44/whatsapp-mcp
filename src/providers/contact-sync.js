import { extractSyncdPatches, newLTHashState, S_WHATSAPP_NET, WAProto } from 'baileys'
import { applyAppStatePage } from 'baileys/lib/Utils/app-state.js'
import { phoneAddress, shortName } from './events.js'

// Lectura independiente de la colección de contactos. El cursor local de la
// sesión pertenece a Baileys y no se modifica al refrescar los nombres.
export async function savedContacts(socket, { extract = extractSyncdPatches, apply = applyAppStatePage } = {}) {
  const name = 'critical_unblock_low'
  const host = socket.getMediaHost()
  const options = { signal: AbortSignal.timeout(20000) }
  let state = newLTHashState()
  const contacts = new Map()
  for (let i = 0; i < 20; i++) {
    options.signal.throwIfAborted()
    const reply = await socket.query({
      tag: 'iq', attrs: { to: S_WHATSAPP_NET, xmlns: 'w:sync:app:state', type: 'set' },
      content: [{ tag: 'sync', attrs: {}, content: [{
        tag: 'collection', attrs: { name, version: String(state.version), return_snapshot: String(!state.version) }
      }] }]
    }, 10000)
    const page = (await extract(reply, options, host))[name]
    if (!page || (!state.version && !page.snapshot && !page.patches.length)) throw Error('Agenda no disponible')
    const next = await apply(name, page, state,
      ids => socket.authState.keys.get('app-state-sync-key', ids), options, host, { snapshot: true, patch: true })
    if (page.snapshot) contacts.clear()
    for (const { index, syncAction, operation } of Object.values(next.mutations)) {
      const id = phoneAddress(index[1])
      if (!id) continue
      const value = syncAction.value
      const contact = value?.contactAction ?? value?.lidContactAction
      const key = JSON.stringify(index)
      if (operation === WAProto.SyncdMutation.SyncdOperation.REMOVE) contacts.delete(key)
      else if (contact) {
        const label = shortName(contact.fullName) ?? shortName(contact.firstName)
        if (label) contacts.set(key, { id, name: label, lid: phoneAddress(contact.lidJid), phoneNumber: phoneAddress(contact.pnJid) })
        else contacts.delete(key)
      }
    }
    if (!page.hasMorePatches) return [...contacts.values()]
    if (next.state.version <= state.version) break
    state = next.state
  }
  throw Error('Agenda incompleta')
}
